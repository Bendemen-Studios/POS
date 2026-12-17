import crypto from 'crypto';
import db from './db';

let tableReady;
async function ensureQueueTable() {
  if (!tableReady) {
    tableReady = db.query(`
      CREATE TABLE IF NOT EXISTS pos_core_commands (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        command_id VARCHAR(128) NOT NULL UNIQUE,
        action VARCHAR(64) NOT NULL,
        payload JSON NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        attempts INT NOT NULL DEFAULT 0,
        result JSON DEFAULT NULL,
        last_error VARCHAR(500) DEFAULT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        claimed_at TIMESTAMP NULL,
        completed_at TIMESTAMP NULL,
        INDEX idx_status_created (status, created_at),
        INDEX idx_status_claimed (status, claimed_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `).catch(error => { tableReady = null; throw error; });
  }
  await tableReady;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Share outstanding reads across both POS processes. Only an explicitly
// idempotent WooCommerce gateway write may reuse an earlier mutation result.
// Never expire a pending checkout simply because its HTTP caller timed out.
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, stable(value[key])])
  );
  return value;
}

function readOnly(payload) {
  if (payload.route === '/bdmpos/v1/woocommerce') {
    return payload.method === 'POST' && String(payload.body?.method || '').toUpperCase() === 'GET';
  }
  return payload.method === 'GET';
}

function mutationKey(payload) {
  const b = payload.body;
  if (payload.method !== 'POST' || payload.route !== '/bdmpos/v1/woocommerce' ||
      !['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(b?.method || '').toUpperCase()) ||
      typeof b?.request_id !== 'string' || !b.request_id || typeof b.path !== 'string') return null;
  return [String(b.method).toUpperCase(), b.path, b.request_id];
}

// Only Core errors proven to occur before the WooCommerce REST mutation
// may be re-executed. Never reset a lost ACK, generic 5xx or WP idem lock.
export function isSafeCheckoutRejection(command) {
  let result = command?.result;
  if (typeof result === 'string') { try { result = JSON.parse(result); } catch { return false; } }
  const code = result?.data?.code;
  return ['failed','review','complete'].includes(command?.status) &&
    ['bdmpos_core_not_configured','bdmpos_core_forbidden','bdmpos_core_woocommerce_unavailable','bdmpos_core_service_user_missing'].includes(code) &&
    [401,503].includes(Number(result?.http_status));
}

async function enqueueCommand(payload) {
  const read = readOnly(payload);
  const mutation = mutationKey(payload);
  const serialized = JSON.stringify(payload);
  if (!read && !mutation) {
    const id = crypto.randomUUID();
    await db.execute("INSERT INTO pos_core_commands (command_id, action, payload) VALUES (?, 'core.request', ?)", [id, serialized]);
    return id;
  }
  const digest = crypto.createHash('sha256').update(JSON.stringify([
    String(process.env.BDMPOS_CORE_URL || ''), mutation ? 'write' : 'read',
    mutation || stable(payload)
  ])).digest('hex');
  const lock = 'bdmpos-q-' + digest.slice(0, 48);
  const conn = await db.getConnection();
  let locked = false;
  try {
    const [locks] = await conn.execute('SELECT GET_LOCK(?, 3) AS acquired', [lock]);
    locked = Number(locks[0]?.acquired) === 1;
    if (!locked) throw new Error('De Core-aanvraag wordt al voorbereid. Probeer dezelfde aanvraag later opnieuw.');
    let rows;
    if (mutation) {
      // Also recognize commands queued by the previous POS version (UUID IDs).
      [rows] = await conn.execute(
        "SELECT command_id,status,attempts,result FROM pos_core_commands WHERE action='core.request' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.route'))='/bdmpos/v1/woocommerce' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.method'))='POST' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.body.method'))=? AND BINARY JSON_UNQUOTE(JSON_EXTRACT(payload,'$.body.path'))=BINARY ? AND BINARY JSON_UNQUOTE(JSON_EXTRACT(payload,'$.body.request_id'))=BINARY ? ORDER BY CASE WHEN status='complete' AND JSON_UNQUOTE(JSON_EXTRACT(result,'$.http_status')) IN ('200','201','204') THEN 0 WHEN status IN ('processing','review') THEN 1 WHEN status='pending' THEN 2 ELSE 3 END,id ASC LIMIT 1",
        mutation
      );
    } else {
      const [outstanding] = await conn.execute(
        "SELECT command_id,payload FROM pos_core_commands WHERE status IN ('pending','processing') AND action='core.request' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.route'))=? ORDER BY id ASC",
        [payload.route]
      );
      const canonical = JSON.stringify(stable(payload));
      rows = outstanding.filter(row => {
        try {
          const existing = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
          return JSON.stringify(stable(existing)) === canonical;
        } catch (_) { return false; }
      });
    }
    if (rows.length) {
      const row = rows[0];
      if (mutation?.[0] === 'POST' && mutation?.[1] === '/orders' &&
          Number(row.attempts) < 5 && isSafeCheckoutRejection(row)) {
        // Re-use the exact command and stable request ID; no new mutation key.
        await conn.execute("UPDATE pos_core_commands SET status='pending',result=NULL,last_error=NULL,claimed_at=NULL,completed_at=NULL WHERE command_id=? AND status=? AND attempts=?", [row.command_id,row.status,row.attempts]);
      }
      return row.command_id;
    }
    const id = mutation ? 'idem-' + digest : crypto.randomUUID();
    await conn.execute("INSERT INTO pos_core_commands (command_id,action,payload) VALUES (?,'core.request',?) ON DUPLICATE KEY UPDATE command_id=command_id", [id, mutation ? serialized : JSON.stringify(stable(payload))]);
    return id;
  } finally {
    let reusable = true;
    if (locked) {
      try { await conn.execute('SELECT RELEASE_LOCK(?)', [lock]); }
      catch (_) { reusable = false; conn.destroy(); }
    }
    if (reusable) conn.release();
  }
}

export async function executeBdmposCoreViaQueue({ method = 'GET', route, params = {}, body = {}, timeoutMs = 115000 }) {
  if (!/^\/bdmpos\/v1\/[a-zA-Z0-9_/-]+$/.test(String(route || '')) || String(route).includes('..')) {
    throw new Error('Ongeldige BDM POS Core-route');
  }
  await ensureQueueTable();
  const payload = { method: String(method).toUpperCase(), route, params, body };
  const commandId = await enqueueCommand(payload);
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const [rows] = await db.query(
      'SELECT status, result, last_error FROM pos_core_commands WHERE command_id = ? LIMIT 1',
      [commandId]
    );
    const command = rows?.[0];
    if (command?.status === 'complete') {
      let result = command.result;
      if (typeof result === 'string') { try { result = JSON.parse(result); } catch (_) {} }
      const status = Number(result?.http_status || 200);
      const data = result?.data ?? result;
      if (status < 200 || status >= 300) {
        const error = new Error(data?.message || data?.error || 'BDM POS Core request failed (HTTP ' + status + ')');
        error.response = { status, data, headers: result?.headers || {} };
        throw error;
      }
      return { status, data, headers: result?.headers || {} };
    }
    if (command?.status === 'review') {
      const error = new Error(command.last_error || 'Core-opdracht heeft een onzekere uitkomst en wacht op controle. Gebruik geen nieuw bestel- of betalingskenmerk.');
      error.code = isSafeCheckoutRejection(command) ? 'BDMPOS_QUEUE_REJECTED_BEFORE_EXECUTION' : 'BDMPOS_QUEUE_REVIEW';
      throw error;
    }
    if (command?.status === 'failed') {
      throw new Error(command.last_error || 'BDM POS Core worker kon de opdracht niet uitvoeren.');
    }
    await sleep(1500);
  }
  const error = new Error(readOnly(payload)
    ? 'Timeout: de leesaanvraag wacht nog op WordPress; een volgende aanvraag hergebruikt de bestaande opdracht.'
    : 'Timeout: WordPress heeft de Core-opdracht nog niet bevestigd. Gebruik geen nieuwe opdracht voor dezelfde aankoop of mutatie.');
  error.code = 'BDMPOS_QUEUE_TIMEOUT';
  error.commandId = commandId;
  throw error;
}

export async function bdmposQueueAxiosAdapter(config) {
  const base = config.baseURL || process.env.BDMPOS_CORE_URL || 'https://invalid.local/wp-json/bdmpos/v1';
  const url = new URL(config.url || '/', base);
  const marker = '/wp-json/bdmpos/v1';
  const markerIndex = url.pathname.indexOf(marker);
  const routePath = markerIndex >= 0 ? url.pathname.slice(markerIndex + marker.length) : url.pathname;
  const route = '/bdmpos/v1' + (routePath.startsWith('/') ? routePath : '/' + routePath);
  const params = { ...Object.fromEntries(url.searchParams.entries()), ...(config.params || {}) };
  let body = config.data || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
  const result = await executeBdmposCoreViaQueue({
    method: String(config.method || 'GET').toUpperCase(),
    route,
    params,
    body: body && typeof body === 'object' ? body : {},
    // Respect the caller's HTTP timeout. Order-list requests use a shorter
    // ceiling so the Admin API returns a useful JSON error before proxy 504s.
    timeoutMs: Number(config.timeout) > 0 ? Math.min(Number(config.timeout), 115000) : 115000
  });
  return { data: result.data, status: result.status, statusText: 'OK', headers: result.headers, config, request: {} };
}
