import crypto from 'crypto';
import db from '../../../lib/db';

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } };

let tableReady;
async function ensureTable() {
  if (!tableReady) tableReady = db.query(`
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
  `).then(() => db.query(`CREATE TABLE IF NOT EXISTS pos_core_worker_heartbeat (lane VARCHAR(10) PRIMARY KEY,last_seen TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB`)).catch(error => { tableReady = null; throw error; });
  await tableReady;
}

function authorized(req) {
  const secret = process.env.BDMPOS_CORE_SECRET || '';
  const supplied = String(req.headers['x-bdm-pos-secret'] || '');
  return secret.length >= 32 && supplied.length === secret.length &&
    crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(supplied));
}

// The outer WooCommerce gateway uses POST even for a genuine GET.
// Keep all mutations ahead of interactive reads, and claim at most one
// bulk/background command per pull. Unconfirmed writes are never replayed
// merely because their lease has expired.
const method = "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload,'$.method')),'GET')";
const route = "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload,'$.route')),'')";
const innerMethod = "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload,'$.body.method')),'')";
const read = "(action='core.request' AND ((" + method + "='GET' AND " + route + "<>'/bdmpos/v1/woocommerce') OR (" + method + "='POST' AND " + route + "='/bdmpos/v1/woocommerce' AND " + innerMethod + "='GET')))";
const bulk = "(" + read + " AND " + route + " IN ('/bdmpos/v1/orders','/bdmpos/v1/catalog','/bdmpos/v1/categories','/bdmpos/v1/customers','/bdmpos/v1/stock','/bdmpos/v1/orders/index'))";

// The claim lock already serializes the small critical section. Repeated idle
// polls must not write heartbeats and sweep every lease on every request.
let lastLeaseSweep = 0;
const lastHeartbeat = new Map();
async function claimCommands(lane = 'legacy') {
  const connection = await db.getConnection();
  let acquired = false, reusable = true;
  try {
    // Serialize the short claim transaction across main, backup and all VPS workers.
    const [locks] = await connection.execute("SELECT GET_LOCK('bdmpos-core-claim', 2) AS acquired");
    acquired = Number(locks[0]?.acquired) === 1;
    if (!acquired) return [];
    await connection.beginTransaction();
    const now = Date.now();
    const updateHeartbeat = lane !== 'legacy' && now - (lastHeartbeat.get(lane) || 0) >= 5000;
    const sweepLeases = now - lastLeaseSweep >= 15000;
    if (updateHeartbeat) await connection.execute('INSERT INTO pos_core_worker_heartbeat(lane,last_seen) VALUES (?,CURRENT_TIMESTAMP()) ON DUPLICATE KEY UPDATE last_seen=CURRENT_TIMESTAMP()',[lane]);
    if (sweepLeases) {
      await connection.query(
        "UPDATE pos_core_commands SET status=IF(attempts>=5,'failed','pending'), last_error=IF(attempts>=5,'Read lease expired after maximum attempts',last_error), claimed_at=NULL WHERE status='processing' AND claimed_at<DATE_SUB(CURRENT_TIMESTAMP(),INTERVAL 5 MINUTE) AND " + read
      );
      // A worker might have committed a WooCommerce mutation but lost its ACK.
      // Preserve the command for reconciliation; a late ACK is still accepted.
      await connection.query(
        "UPDATE pos_core_commands SET status='review',last_error='Worker lease expired: mutation outcome uncertain; verify before retrying' WHERE status='processing' AND claimed_at<DATE_SUB(CURRENT_TIMESTAMP(),INTERVAL 5 MINUTE) AND NOT " + read
      );
    }
    const [active] = lane === 'read' ? [[]] : await connection.query(
      "SELECT id FROM pos_core_commands WHERE status='processing' AND NOT "+read+" LIMIT 1 FOR UPDATE"
    );
    // The VPS executors handle Core REST requests only. Legacy actions continue
    // through WordPress, and never overlap an in-flight write.
    const writesAllowed = !active.length && lane !== 'read';
    let filter = lane === 'read' ? ' AND '+read :
      lane === 'write' ? (writesAllowed ? " AND action='core.request' AND NOT "+read : ' AND 1=0') :
      (writesAllowed ? '' : ' AND '+read);
    if(lane === 'legacy') {
      // Prefer live VPS executors. If they stop polling, WordPress takes over
      // automatically. Legacy stock.set/order.complete always stay in WP.
      const [live] = await connection.query("SELECT lane FROM pos_core_worker_heartbeat WHERE last_seen>=DATE_SUB(CURRENT_TIMESTAMP(),INTERVAL 25 SECOND)");
      const lanes = new Set(live.map(row=>row.lane));
      if(lanes.has('read')) filter += ' AND NOT '+read;
      if(lanes.has('write')) filter += " AND (action<>'core.request' OR "+read+")";
    }
    const [candidates] = await connection.query(
      "SELECT id,command_id,action,payload,attempts,CASE WHEN NOT "+read+" THEN 0 WHEN "+bulk+" THEN 2 ELSE 1 END AS priority FROM pos_core_commands WHERE status='pending' AND (attempts<5 OR NOT "+read+")"+filter+" ORDER BY priority,id ASC LIMIT "+(lane==='legacy'?5:1)+" FOR UPDATE"
    );
    const writes = candidates.filter(row => Number(row.priority) === 0);
    const interactive = candidates.filter(row => Number(row.priority) === 1);
    // WordPress executes its batch sequentially; don't mix a write batch with
    // expensive background jobs. VPS readers each claim just one job.
    const rows = writes.length ? writes : interactive.length ? interactive : candidates.slice(0,1);
    if (rows.length) {
      await connection.query(
        "UPDATE pos_core_commands SET status='processing',attempts=attempts+1,claimed_at=CURRENT_TIMESTAMP() WHERE id IN (?) AND status='pending'",
        [rows.map(row => row.id)]
      );
    }
    await connection.commit();
    if (sweepLeases) lastLeaseSweep = now;
    if (updateHeartbeat) lastHeartbeat.set(lane,now);
    return rows.map(({priority,attempts,...command}) => ({...command,attempt:Number(attempts)+1}));
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    if (acquired) {
      try { await connection.query("SELECT RELEASE_LOCK('bdmpos-core-claim')"); }
      catch (_) { reusable=false; connection.destroy(); }
    }
    if(reusable) connection.release();
  }
}

export default async function handler(req, res) {
  if (!authorized(req)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const action = String(req.query.action || '');

  // A probe only validates the shared secret and endpoint availability.
  // Keep it ahead of ensureTable() so diagnostics never run DDL or touch queue data.
  if (req.method === 'GET' && action === 'probe') {
    return res.status(200).json({ success: true, authenticated: true, endpoint: 'reachable', destructive: false, worker_lanes: 1 });
  }

  try {
    await ensureTable();
    if (req.method === 'POST' && action === 'enqueue') {
      const commandId = String(req.body?.command_id || '').slice(0, 128);
      const commandAction = String(req.body?.action || '');
      const payload = req.body?.payload;
      if (!/^[a-zA-Z0-9._:-]{8,128}$/.test(commandId) ||
          !['order.complete', 'stock.set', 'core.request'].includes(commandAction) ||
          !payload || typeof payload !== 'object' || Array.isArray(payload) ||
          (commandAction === 'core.request' && (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(String(payload.method || 'GET').toUpperCase()) || !String(payload.route || '').startsWith('/bdmpos/v1/') || String(payload.route || '').includes('..')))) {
        return res.status(400).json({ success: false, error: 'Invalid command. Order creation is intentionally disabled until checkout migration is separately tested.' });
      }
      await db.query(
        "INSERT IGNORE INTO pos_core_commands (command_id, action, payload) VALUES (?, ?, ?)",
        [commandId, commandAction, JSON.stringify(payload)]
      );
      const [rows] = await db.query('SELECT command_id, status FROM pos_core_commands WHERE command_id = ? LIMIT 1', [commandId]);
      return res.status(202).json({ success: true, command: rows[0] });
    }
    if (req.method === 'GET' && action === 'pull') {
      const lane = ['read','write'].includes(req.query.lane) ? req.query.lane : 'legacy';
      const commands = await claimCommands(lane);
      return res.status(200).json({ success: true, commands });
    }
    if (req.method === 'POST' && action === 'ack') {
      const commandId = String(req.body?.command_id || '').slice(0, 128);
      const success = req.body?.success === true;
      const result = req.body?.result ?? null;
      const error = String(req.body?.error || '').slice(0, 500);
      if (!commandId) return res.status(400).json({ success: false, error: 'command_id required' });
      const attempt = Number(req.body?.attempt);
      const hasAttempt = Number.isSafeInteger(attempt) && attempt>0;
      const desired = req.body?.review === true ? 'review' : success ? 'complete' : 'failed';
      const [update] = await db.query(
        "UPDATE pos_core_commands SET status=?,result=?,last_error=?,completed_at=CURRENT_TIMESTAMP() WHERE command_id=? AND status IN ('processing','review')"+(hasAttempt?' AND attempts=?':''),
        [desired,JSON.stringify(result),error||null,commandId,...(hasAttempt?[attempt]:[])]
      );
      if (!update.affectedRows) {
        const [existing] = await db.execute('SELECT status,attempts FROM pos_core_commands WHERE command_id=? LIMIT 1',[commandId]);
        if (existing[0]?.status===desired && (!hasAttempt || Number(existing[0].attempts)===attempt)) return res.status(200).json({success:true,idempotent:true});
        return res.status(409).json({ success: false, error: 'Command is not currently processing' });
      }
      return res.status(200).json({ success: true });
    }
    if (req.method === 'GET' && action === 'status') {
      const commandId = String(req.query.command_id || '').slice(0, 128);
      const [rows] = await db.query(
        'SELECT command_id, action, status, result, last_error, created_at, completed_at FROM pos_core_commands WHERE command_id = ? LIMIT 1',
        [commandId]
      );
      return rows.length ? res.status(200).json({ success: true, command: rows[0] }) : res.status(404).json({ success: false, error: 'Command not found' });
    }
    res.setHeader('Allow', ['GET', 'POST']);
    return res.status(405).json({ success: false, error: 'Unsupported method or action' });
  } catch (error) {
    console.error('[BDM POS COMMAND QUEUE]', error.message);
    return res.status(503).json({ success: false, error: 'Command queue unavailable' });
  }
}