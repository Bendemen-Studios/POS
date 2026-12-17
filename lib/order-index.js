import db from './db';
import { createHash } from 'crypto';
import { fetchBdmposOrders } from './bdmpos-core';
import { isPosPurchase, getPosPurchaseReference } from './pos-purchase-reference.mjs';

const scope = () => createHash('sha256').update(process.env.BDMPOS_CORE_URL || 'default').digest('hex');
let ready, running, retryAt = 0;
async function init() {
  if (!ready) ready = (async () => {
    await db.query('CREATE TABLE IF NOT EXISTS pos_order_index (scope_key CHAR(64) NOT NULL, order_id BIGINT UNSIGNED NOT NULL, is_pos TINYINT NOT NULL, payload LONGTEXT NOT NULL, PRIMARY KEY(scope_key,order_id), INDEX source_id(scope_key,is_pos,order_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
    await db.query('CREATE TABLE IF NOT EXISTS pos_order_sync (scope_key CHAR(64) PRIMARY KEY, next_page INT NOT NULL DEFAULT 1, finished TINYINT NOT NULL DEFAULT 0, updated_at BIGINT NOT NULL DEFAULT 0) ENGINE=InnoDB');
  })().catch(e => { ready = null; throw e; });
  return ready;
}
async function synchronize() {
  await init();
  const key = scope();
  const conn = await db.getConnection();
  const lock = 'pos-orders-' + key.slice(0,40);
  let acquired = false;
  try {
    const [locks] = await conn.query('SELECT GET_LOCK(?,0) AS acquired',[lock]);
    acquired = Number(locks[0].acquired) === 1;
    if (!acquired) return;
    await conn.execute('INSERT IGNORE INTO pos_order_sync(scope_key) VALUES (?)',[key]);
    const [states] = await conn.execute('SELECT * FROM pos_order_sync WHERE scope_key=?',[key]);
    const state = states[0];
    if (state.finished && Date.now()-Number(state.updated_at)<300000) return;
    let page = state.finished ? 1 : Number(state.next_page);
    while (true) {
      const data = await fetchBdmposOrders({page,perPage:100,source:'all'});
      const rows = data.orders.map(o => {
        const pos = isPosPurchase(o);
        return [key,o.id,pos?1:0,JSON.stringify({id:o.id,number:o.number,status:o.status,total:o.total,is_pos_purchase:pos,pos_purchase_reference:getPosPurchaseReference(o),billing:{first_name:o.billing?.first_name,last_name:o.billing?.last_name}})];
      });
      const more = data.orders.length>0 && (data.has_more || page<Number(data.total_pages||1));
      await conn.beginTransaction();
      try {
        if (rows.length) await conn.query('INSERT INTO pos_order_index(scope_key,order_id,is_pos,payload) VALUES ? ON DUPLICATE KEY UPDATE is_pos=VALUES(is_pos),payload=VALUES(payload)',[rows]);
        await conn.execute('UPDATE pos_order_sync SET next_page=?,finished=?,updated_at=? WHERE scope_key=?',[more?page+1:1,more?0:1,Date.now(),key]);
        await conn.commit();
      } catch(e) { await conn.rollback(); throw e; }
      if (!more) break;
      page++;
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
  } finally {
    try { if(acquired) await conn.query('SELECT RELEASE_LOCK(?)',[lock]); } finally { conn.release(); }
  }
}
export async function indexedOrderPage(query) {
  await init();
  if (!running && Date.now()>=retryAt) {
    running = synchronize().catch(e=>{retryAt=Date.now()+30000;console.warn('Order index sync:',e.message);}).finally(()=>{running=null;});
  }
  const key=scope();
  const where='scope_key=?'+(['pos','online'].includes(query.source)?' AND is_pos=?':'');
  const args=[key,...(['pos','online'].includes(query.source)?[query.source==='pos'?1:0]:[])];
  const size=Math.max(1,Math.min(100,Math.trunc(Number(query.perPage)||10)));
  const page=Math.max(1,Math.trunc(Number(query.page)||1));
  const [counts]=await db.execute('SELECT COUNT(*) AS n FROM pos_order_index WHERE '+where,args);
  const [rows]=await db.execute('SELECT payload FROM pos_order_index WHERE '+where+' ORDER BY order_id DESC LIMIT ? OFFSET ?',[...args,size,(page-1)*size]);
  const [states]=await db.execute('SELECT finished,updated_at,next_page FROM pos_order_sync WHERE scope_key=?',[key]);
  const [allCounts]=await db.execute('SELECT COUNT(*) AS n FROM pos_order_index WHERE scope_key=?',[key]);
  const total=Number(counts[0].n), finished=Boolean(states[0]?.finished);
  return {success:true,orders:rows.map(r=>JSON.parse(r.payload)),count:rows.length,total:finished?total:null,total_pages:Math.max(1,Math.ceil(total/size)),has_more:page*size<total,loading:!finished&&!rows.length,syncing:!finished,sync_progress:{indexed:Number(allCounts[0].n),next_page:Number(states[0]?.next_page||1),finished},cached:true,source:'bdmpos-core',read_only:true};
}
