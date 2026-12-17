import pool from './db';
import { createHash, randomUUID } from 'crypto';

let ready;
const inflight = new Map();
const retryAfter = new Map();
const scope = () => createHash('sha256').update(process.env.BDMPOS_CORE_URL || process.env.WOOCOMMERCE_URL || 'default').digest('hex');

function init() {
  if (!ready) ready = (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS pos_order_page_cache (
      cache_key CHAR(64) PRIMARY KEY, scope_key CHAR(64) NOT NULL,
      payload LONGTEXT NOT NULL, updated_at BIGINT NOT NULL,
      INDEX scope_age (scope_key, updated_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await pool.query(`CREATE TABLE IF NOT EXISTS pos_order_page_revision (
      scope_key CHAR(64) PRIMARY KEY, revision CHAR(36) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  })().catch(e => { ready = null; throw e; });
  return ready;
}

// Shared by all Next.js API bundles and POS processes. A read started before
// a correction can finish later, but can only write its old revision's key.
async function advanceRevision(namespace) {
  await init();
  const revision = randomUUID();
  await pool.execute('INSERT INTO pos_order_page_revision (scope_key,revision) VALUES (?,?) ON DUPLICATE KEY UPDATE revision=VALUES(revision)', [namespace,revision]);
  return revision;
}
async function currentRevision(namespace) {
  await init();
  const [rows] = await pool.execute('SELECT revision FROM pos_order_page_revision WHERE scope_key=?', [namespace]);
  return rows[0]?.revision || 'initial-v2';
}
export async function invalidateOrderPages() {
  try {
    await advanceRevision(scope());
    retryAfter.clear();
    return true;
  } catch (e) {
    console.warn('Order cache invalidation:', e.message);
    return false;
  }
}

export async function cachedOrderPage(query, load, options = {}) {
  const namespace = scope();
  // Fresh is explicit user refresh, never the ten-second background poll.
  const revision = options?.fresh === true ? await advanceRevision(namespace) : await currentRevision(namespace);
  const key = createHash('sha256').update(JSON.stringify([namespace, revision, query])).digest('hex');
  let cached;
  const [rows] = await pool.execute('SELECT payload, updated_at FROM pos_order_page_cache WHERE cache_key = ?', [key]);
  if (rows.length) {
    try { cached = { data: JSON.parse(rows[0].payload), at: Number(rows[0].updated_at) }; }
    catch (e) { console.warn('Order cache decode:', e.message); }
  }
  if (cached && Date.now() - cached.at < 30000) return { ...cached.data, cached: true, cached_at: cached.at };
  if (!inflight.has(key) && (retryAfter.get(key) || 0) <= Date.now()) {
    const pending = (async () => {
      // The revision also distinguishes queued reads from pre-correction reads.
      const data = await load(query, revision);
      const minimal = { ...data, orders: data.orders.map(o => ({
        id: o.id, number: o.number, status: o.status, total: o.total,
        is_pos_purchase: o.is_pos_purchase, pos_purchase_reference: o.pos_purchase_reference,
        billing: { first_name: o.billing?.first_name, last_name: o.billing?.last_name }
      })) };
      const at = Date.now();
      if (revision !== await currentRevision(namespace)) return null;
      await pool.execute('INSERT INTO pos_order_page_cache (cache_key,scope_key,payload,updated_at) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE payload=VALUES(payload),updated_at=VALUES(updated_at)', [key,namespace,JSON.stringify(minimal),at]);
      await pool.execute('DELETE FROM pos_order_page_cache WHERE updated_at < ?', [at - 86400000]);
      retryAfter.delete(key);
      return minimal;
    })().catch(e => {
      const until = Date.now() + 15000;
      retryAfter.set(key, until);
      for (const [k,v] of retryAfter) if (v <= Date.now()) retryAfter.delete(k);
      console.warn('Order cache refresh:', e.message);
      return null;
    }).finally(() => inflight.delete(key));
    inflight.set(key,pending);
  }
  if (cached && Date.now() - cached.at < 86400000) {
    return { ...cached.data, cached: true, stale: true, refreshing: inflight.has(key), cached_at: cached.at };
  }
  return { success: true, loading: true, orders: [], total: null, total_pages: 1 };
}
