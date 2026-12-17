import pool from './db';
import { createHash } from 'crypto';

let ready;
const inflight = new Map();
let generation = 0;
const retryAfter = new Map();
const prefetching = new Set();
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
  generation++;
  retryAfter.clear();
  try {
    await init();
    await pool.execute('DELETE FROM pos_order_page_cache WHERE scope_key = ?', [scope()]);
  } catch (e) { console.warn('Order cache invalidation:', e.message); }
}
export async function cachedOrderPage(query, load, prefetch = true) {
  const namespace = scope();
  const key = createHash('sha256').update(JSON.stringify([namespace, query])).digest('hex');
  let cached;
  try {
    await init();
    const [rows] = await pool.execute('SELECT payload, updated_at FROM pos_order_page_cache WHERE cache_key = ?', [key]);
    if (rows.length) cached = { data: JSON.parse(rows[0].payload), at: Number(rows[0].updated_at) };
  } catch (e) { console.warn('Order cache read:', e.message); }
  function warmNext(data) {
    if (!prefetch || !data) return;
    if (prefetching.has(namespace) || inflight.size > 0) return;
    prefetching.add(namespace);
    const epoch = generation;
    (async () => {
      // Warm the first page of the other filters before deeper pagination.
      if (['pos', 'online', 'all'].includes(query.source)) {
        for (const source of ['pos', 'online', 'all']) {
          if (epoch !== generation) return;
          if (source === query.source && Number(query.page) === 1) continue;
          const first = { ...query, page: '1', source };
          await cachedOrderPage(first, load, false);
          const firstKey = createHash('sha256').update(JSON.stringify([namespace, first])).digest('hex');
          if (inflight.has(firstKey)) {
            const loaded = await inflight.get(firstKey);
            if (!loaded) return;
          }
        }
      }
      let previous = data;
      for (let offset = 1; offset <= 2; offset++) {
        if (epoch !== generation || !(previous.has_more || Number(previous.total_pages) >= Number(query.page) + offset)) break;
        const next = { ...query, page: String(Number(query.page) + offset) };
        const result = await cachedOrderPage(next, load, false);
        const nextKey = createHash('sha256').update(JSON.stringify([namespace, next])).digest('hex');
        previous = inflight.has(nextKey) ? await inflight.get(nextKey) : result;
        if (!previous || previous.loading || epoch !== generation) break;
      }
    })().catch(e => console.warn('Order prefetch:', e.message)).finally(() => prefetching.delete(namespace));
  }
  if (cached && Date.now() - cached.at < 30000) {
    warmNext(cached.data);
    return { ...cached.data, cached: true, cached_at: cached.at };
  }
  if (!inflight.has(key) && (retryAfter.get(key) || 0) <= Date.now()) {
    const startedGeneration = generation;
    const pending = (async () => {
      const data = await load(query);
      // Store only fields required by the admin overview, not addresses or payment metadata.
      const minimal = { ...data, orders: data.orders.map(o => ({
        id: o.id, number: o.number, status: o.status, total: o.total,
        is_pos_purchase: o.is_pos_purchase, pos_purchase_reference: o.pos_purchase_reference,
        billing: { first_name: o.billing?.first_name, last_name: o.billing?.last_name }
      })) };
      const at = Date.now();
      try {
        await init();
        if (startedGeneration !== generation) return minimal;
        await pool.execute('INSERT INTO pos_order_page_cache (cache_key,scope_key,payload,updated_at) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE payload=VALUES(payload),updated_at=VALUES(updated_at)', [key,namespace,JSON.stringify(minimal),at]);
        await pool.execute('DELETE FROM pos_order_page_cache WHERE updated_at < ?', [at - 86400000]);
      } catch (e) { console.warn('Order cache write:', e.message); }
      return minimal;
    })().catch(e => {
      retryAfter.set(key, Date.now() + 15000);
      console.warn('Order cache refresh:', e.message);
      return null;
    }).finally(() => inflight.delete(key));
    inflight.set(key,pending);
    if (prefetch) pending.then(data => { if (startedGeneration === generation) warmNext(data); });
  }
  if (cached && Date.now() - cached.at < 86400000) {
    return { ...cached.data, cached: true, stale: true, refreshing: inflight.has(key), cached_at: cached.at };
  }
  // Never hold the HTTP connection open for the entire WordPress queue wait.
  return { success: true, loading: true, orders: [], total: null, total_pages: 1 };
}
