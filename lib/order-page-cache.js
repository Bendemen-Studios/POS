import pool from './db';
import { createHash } from 'crypto';

let ready;
const inflight = new Map();
const scope = () => createHash('sha256').update(process.env.BDMPOS_CORE_URL || process.env.WOOCOMMERCE_URL || 'default').digest('hex');
function init() {
  if (!ready) ready = pool.query(`CREATE TABLE IF NOT EXISTS pos_order_page_cache (
    cache_key CHAR(64) PRIMARY KEY, scope_key CHAR(64) NOT NULL,
    payload LONGTEXT NOT NULL, updated_at BIGINT NOT NULL,
    INDEX scope_age (scope_key, updated_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch(e => { ready = null; throw e; });
  return ready;
}
export async function invalidateOrderPages() {
  try {
    await init();
    await pool.execute('DELETE FROM pos_order_page_cache WHERE scope_key = ?', [scope()]);
  } catch (e) { console.warn('Order cache invalidation:', e.message); }
}
export async function cachedOrderPage(query, load) {
  const namespace = scope();
  const key = createHash('sha256').update(JSON.stringify([namespace, query])).digest('hex');
  let cached;
  try {
    await init();
    const [rows] = await pool.execute('SELECT payload, updated_at FROM pos_order_page_cache WHERE cache_key = ?', [key]);
    if (rows.length) cached = { data: JSON.parse(rows[0].payload), at: Number(rows[0].updated_at) };
  } catch (e) { console.warn('Order cache read:', e.message); }
  if (cached && Date.now() - cached.at < 30000) return { ...cached.data, cached: true, cached_at: cached.at };
  if (!inflight.has(key)) {
    const pending = (async () => {
      const data = await load();
      // Store only fields required by the admin overview, not addresses or payment metadata.
      const minimal = { ...data, orders: data.orders.map(o => ({
        id: o.id, number: o.number, status: o.status, total: o.total,
        is_pos_purchase: o.is_pos_purchase, pos_purchase_reference: o.pos_purchase_reference,
        billing: { first_name: o.billing?.first_name, last_name: o.billing?.last_name }
      })) };
      const at = Date.now();
      try {
        await init();
        await pool.execute('INSERT INTO pos_order_page_cache (cache_key,scope_key,payload,updated_at) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE payload=VALUES(payload),updated_at=VALUES(updated_at)', [key,namespace,JSON.stringify(minimal),at]);
        await pool.execute('DELETE FROM pos_order_page_cache WHERE updated_at < ?', [at - 86400000]);
      } catch (e) { console.warn('Order cache write:', e.message); }
      return minimal;
    })().finally(() => inflight.delete(key));
    inflight.set(key,pending);
  }
  try { return await inflight.get(key); }
  catch (e) {
    if (cached && Date.now() - cached.at < 86400000) return { ...cached.data, cached: true, stale: true, cached_at: cached.at };
    throw e;
  }
}
