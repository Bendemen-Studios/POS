import crypto from 'crypto';
import db from './db';
import { executeAuthorizedCheckout } from '../pages/api/woocommerce/checkout';
import { isSafeCheckoutRejection } from './bdmpos-core-queue';
import { callBdmposWooApi } from './bdmpos-core';
import { ensureOrderIdempotencyTable } from './orderIdempotency';
import { redeemCustomerPoints } from './customerPoints';
import { invalidateOrderPages } from './order-page-cache';

export const MAX_SALE_ATTEMPTS = 5;
const DELAYS = [5000,15000,30000,60000];
const LEASE_MS = 8*60*1000;
let ready;
export function ensurePaidSales() {
  if (!ready) ready = (async () => {
    await db.query(`CREATE TABLE IF NOT EXISTS pos_paid_sales (
      client_order_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY,
      store_id VARCHAR(50) NOT NULL, registered_by VARCHAR(50) NOT NULL,
      payload JSON NOT NULL, original_payload JSON NOT NULL, payload_hash CHAR(64) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'queued', attempts INT UNSIGNED NOT NULL DEFAULT 0,
      total_attempts INT UNSIGNED NOT NULL DEFAULT 0, next_attempt_at BIGINT UNSIGNED NOT NULL,
      last_error VARCHAR(1000) DEFAULT NULL, woo_order_id BIGINT UNSIGNED DEFAULT NULL UNIQUE,
      points_pending TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX due_sales (status,next_attempt_at), INDEX store_status(store_id,status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.query(`CREATE TABLE IF NOT EXISTS pos_paid_sale_events (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      client_order_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
      event VARCHAR(32) NOT NULL, actor VARCHAR(50) NOT NULL, detail VARCHAR(1000) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX sale_events(client_order_id,id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  })().catch(e => { ready=null; throw e; });
  return ready;
}
const parse = x => typeof x === 'string' ? JSON.parse(x) : x;
const text = (value, n=1000) => String(value ?? '').replace(/https?:\/\/[^\s]+/gi,'[URL]').replace(/(password|authorization|consumer_secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi,'$1=[verborgen]').slice(0,n);
function failure(message,status=400) { const e=new Error(message);e.status=status;return e; }
const positiveId = n => Number.isSafeInteger(Number(n)) && Number(n)>0;
function normalize(raw,id) {
  if (!raw || typeof raw!=='object' || !Array.isArray(raw.orderItems) || !raw.orderItems.length || raw.orderItems.length>500) throw failure('Geen geldige verkoopregels.');
  if (!['cash','manual_pin','sumup'].includes(raw.paymentMethod)) throw failure('Ongeldige betaalmethode.');
  const storeId=String(raw.storeId||'').trim();
  if (!storeId || storeId.length>50) throw failure('Ongeldig filiaal.');
  const orderItems=raw.orderItems.map(item=>{
    if (!item || typeof item!=='object') throw failure('Ongeldige verkoopregel.');
    return {id:String(item.id??'').slice(0,128),product_id:item.product_id,variation_id:item.variation_id,name:text(item.name||item.title||'Artikel',255),price:item.price,quantity:item.quantity};
  });
  const totals=raw.totals||{};
  return {clientOrderId:id,orderItems,paymentMethod:raw.paymentMethod,storeId,cashierId:String(raw.cashierId||'').slice(0,50),customerId:raw.customerId||0,
    totals:{subtotal:totals.subtotal,discountAmount:totals.discountAmount||0,pointsDiscount:totals.pointsDiscount||0,pointsUsed:totals.pointsUsed||0,totalPaid:totals.totalPaid},
    cashDetails:raw.paymentMethod==='cash'?{cashGiven:raw.cashDetails?.cashGiven,changeDue:raw.cashDetails?.changeDue}:null,
    created_at:String(raw.created_at||'').slice(0,50)};
}
function saleId(value) {
  const id=String(value||'');
  if (!id || id.length>128 || /[\x00-\x1f\x7f]/.test(id)) throw failure('Ongeldig lokaal bestel-ID.');
  return id;
}
const event = (id,name,actor,detail) => db.execute('INSERT INTO pos_paid_sale_events(client_order_id,event,actor,detail) VALUES (?,?,?,?)',[id,name,String(actor||'system').slice(0,50),text(detail)]);
async function get(id) {
  const [rows]=await db.execute('SELECT * FROM pos_paid_sales WHERE client_order_id=?',[id]);
  return rows[0]||null;
}
export function saleStatus(row) {
  return {clientOrderId:row.client_order_id,status:row.status,attempts:Number(row.attempts),totalAttempts:Number(row.total_attempts),
    nextAttemptAt:Number(row.next_attempt_at),error:row.last_error,wooOrderId:row.woo_order_id?Number(row.woo_order_id):null,pointsPending:!!row.points_pending};
}
export async function registerPaidSale(raw, user, localReview='') {
  await ensurePaidSales();
  const id=saleId(raw?.clientOrderId);
  const payload=normalize(raw,id);
  const serialized=JSON.stringify(payload);
  const hash=crypto.createHash('sha256').update(serialized).digest('hex');
  const review=text(localReview);
  const [insert]=await db.execute(`INSERT IGNORE INTO pos_paid_sales(client_order_id,store_id,registered_by,payload,original_payload,payload_hash,status,next_attempt_at,last_error)
    VALUES (?,?,?,?,?,?,?,?,?)`,[id,payload.storeId,String(user.id),serialized,serialized,hash,review?'review':'queued',Date.now(),review||null]);
  const row=await get(id);
  if (!row || row.payload_hash!==hash) throw failure('Dit bestel-ID is al geregistreerd met andere gegevens. Betaal niet opnieuw; laat de manager de bestelling controleren.',409);
  if(insert.affectedRows) await event(id,'registered',user.id,review||'Betaalde verkoop ontvangen van kassa.').catch(e=>console.warn('[PAID SALE EVENT]',e.code));
  return saleStatus(row);
}
async function withSaleLock(id,callback) {
  const conn=await db.getConnection();
  const lock='bdmpos-sale-'+crypto.createHash('sha256').update(id).digest('hex').slice(0,40);
  let acquired=false,reusable=true;
  try {
    const [rows]=await conn.execute('SELECT GET_LOCK(?,0) AS acquired',[lock]);
    acquired=Number(rows[0]?.acquired)===1;
    if(!acquired) return null;
    return await callback();
  } finally {
    if(acquired) { try { await conn.execute('SELECT RELEASE_LOCK(?)',[lock]); } catch { reusable=false;conn.destroy(); } }
    if(reusable)conn.release();
  }
}
async function coreCommands(id) {
  try {
    const [rows]=await db.execute(`SELECT command_id,status,attempts,result,last_error FROM pos_core_commands
      WHERE action='core.request' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.route'))='/bdmpos/v1/woocommerce'
      AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.body.method'))='POST'
      AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.body.path'))='/orders'
      AND BINARY JSON_UNQUOTE(JSON_EXTRACT(payload,'$.body.request_id'))=BINARY ? ORDER BY id DESC`,[id]);
    return rows;
  } catch(e) { if(e.code==='ER_NO_SUCH_TABLE')return [];throw e; }
}
async function priorClaim(id) {
  try { const [rows]=await db.execute('SELECT status,woo_order_id FROM pos_order_idempotency WHERE client_order_id=?',[id]); return rows[0]||null; }
  catch(e) { if(e.code==='ER_NO_SUCH_TABLE')return null;throw e; }
}
function queueMode() {
  return Boolean(process.env.BDMPOS_CORE_URL && process.env.BDMPOS_CORE_SECRET) &&
    String(process.env.BDMPOS_CORE_TRANSPORT||'queue').trim().toLowerCase()!=='direct';
}
function terminalCommand(command) {
  if(isSafeCheckoutRejection(command))return false;
  if(command.status==='review'||command.status==='failed')return true;
  if(command.status!=='complete')return false;
  let result;try{result=parse(command.result);}catch{return true;}
  return !(Number(result?.http_status)>=200&&Number(result?.http_status)<300);
}
async function runCheckout(payload,id) {
  let status=500,data={};
  const res={status(n){status=n;return this;},json(body){data=body||{};return this;},setHeader(){}};
  await executeAuthorizedCheckout({method:'POST',headers:{'idempotency-key':id},body:payload},res);
  return {status,data};
}
export async function processNextPaidSale() {
  await ensurePaidSales();
  const now=Date.now();
  const [due]=await db.execute("SELECT client_order_id FROM pos_paid_sales WHERE status IN ('queued','retry','processing') AND next_attempt_at<=? ORDER BY next_attempt_at,created_at LIMIT 8",[now]);
  for(const candidate of due) {
    const result=await withSaleLock(candidate.client_order_id,async()=>{
      const row=await get(candidate.client_order_id);
      if(!row||!['queued','retry','processing'].includes(row.status)||Number(row.next_attempt_at)>Date.now())return {skipped:true};
      const id=row.client_order_id;
      if(Number(row.attempts)>=MAX_SALE_ATTEMPTS) {
        await db.execute("UPDATE pos_paid_sales SET status='review',last_error=? WHERE client_order_id=?",[row.last_error||'Laatste verwerking niet bevestigd. Controleer WooCommerce voordat je opnieuw probeert.',id]);
        await event(id,'review','system','Retrylimiet bereikt.').catch(()=>{});
        return {processed:true};
      }
      const attempt=Number(row.attempts)+1;
      await db.execute("UPDATE pos_paid_sales SET status='processing',attempts=?,total_attempts=total_attempts+1,next_attempt_at=? WHERE client_order_id=?",[attempt,Date.now()+LEASE_MS,id]);
      let error='',permanent=false,wooId=row.woo_order_id||null,pointsPending=!!row.points_pending,completed=false;
      try {
        const payload=parse(row.payload);
        if(!queueMode()) {
          permanent=true;throw new Error('Veilige automatische herstelverwerking vereist de Core-wachtrij. Controleer de POS-configuratie.');
        }
        if(pointsPending&&wooId) {
          // A confirmed order is never created again to repair loyalty points.
          await redeemCustomerPoints({customerId:Number(payload.customerId),pointsUsed:Number(payload.totals.pointsUsed),orderId:Number(wooId)});
          pointsPending=false;completed=true;
        } else {
          const outcome=await runCheckout(payload,id);
          const data=outcome.data;
          if(outcome.status===200&&data.success&&positiveId(data.order?.id)) {
            wooId=Number(data.order.id);
            pointsPending=data.pointsSyncPending===true;
            // A crash between completing checkout and recording the outbox
            // result can return an idempotent Woo order on the next attempt.
            // Verify/retry only its order-linked points operation.
            if(data.idempotent&&Number(payload.customerId)>0&&Number(payload.totals?.pointsUsed||0)>0) {
              const redeemed=Number(data.order.meta_data?.find(m=>m.key==='_bdm_points_redeemed')?.value||0);
              if(redeemed!==Number(payload.totals.pointsUsed)) {
                try { await redeemCustomerPoints({customerId:Number(payload.customerId),pointsUsed:Number(payload.totals.pointsUsed),orderId:wooId});pointsPending=false; }
                catch { pointsPending=true; }
              }
            }
            completed=!pointsPending;
            if(pointsPending){error='WooCommerce-bestelling aangemaakt; punteninwisseling niet bevestigd.';permanent=true;}
          } else {
            error=text(data.error||'Checkout HTTP '+outcome.status);
            const commands=await coreCommands(id);
            const rejected=commands.find(terminalCommand);
            permanent=Boolean(data.review||rejected||[400,401,403,422].includes(outcome.status));
            if(rejected)error=text([error,rejected.last_error,parse(rejected.result)?.data?.message,parse(rejected.result)?.data?.data?.message].filter(Boolean).join(' — '));
            if(data.wooOrderId) { error+=' Eerder WooCommerce-ID: '+Number(data.wooOrderId);permanent=true; }
          }
        }
      } catch(e) {error=text(e.message||'Verwerking niet bevestigd.');if(e.status===400)permanent=true;}
      const status=completed?'complete':permanent||attempt>=MAX_SALE_ATTEMPTS?'review':'retry';
      const next=status==='retry'?Date.now()+DELAYS[Math.min(attempt-1,DELAYS.length-1)]:0;
      try {
        await db.execute('UPDATE pos_paid_sales SET status=?,last_error=?,next_attempt_at=?,woo_order_id=?,points_pending=? WHERE client_order_id=?',[status,completed?null:error||'Onbekende fout',next,wooId,pointsPending?1:0,id]);
      } catch(e) {
        // Unique Woo order ID prevents linking one order to multiple sales.
        if(e.code!=='ER_DUP_ENTRY')throw e;
        await db.execute("UPDATE pos_paid_sales SET status='review',last_error=?,next_attempt_at=0 WHERE client_order_id=?",['WooCommerce-order is al aan een andere POS-verkoop gekoppeld. Controleer de administratie.',id]);
        await event(id,'review','system','Dubbele WooCommerce-koppeling geblokkeerd.').catch(()=>{});
        return {processed:true};
      }
      await event(id,status,'system','Poging '+attempt+'/'+MAX_SALE_ATTEMPTS+': '+(completed?'WooCommerce #'+wooId+' bevestigd.':error)).catch(()=>{});
      if(completed)await invalidateOrderPages().catch(()=>{});
      return {processed:true,status};
    });
    if(result?.processed)return result;
  }
  return {processed:false};
}
export async function listPaidSales({id,includeComplete=false,includeArchived=false}={}) {
  await ensurePaidSales();
  if(id) {
    const row=await get(saleId(id));if(!row)throw failure('Bestelling niet gevonden.',404);
    const [history]=await db.execute('SELECT event,actor,detail,created_at FROM pos_paid_sale_events WHERE client_order_id=? ORDER BY id DESC LIMIT 50',[id]);
    const commands=await coreCommands(id);
    return {sale:{...saleStatus(row),payload:parse(row.payload),originalPayload:parse(row.original_payload),storeId:row.store_id,createdAt:row.created_at,updatedAt:row.updated_at,history,
      coreCommands:commands.map(c=>({id:c.command_id,status:c.status,attempts:Number(c.attempts),error:text(c.last_error||parse(c.result)?.data?.message||parse(c.result)?.data?.data?.message||''),safeRejected:isSafeCheckoutRejection(c)}))}};
  }
  const excluded=[];
  if(!includeComplete)excluded.push("'complete'");
  if(!includeArchived)excluded.push("'archived'");
  const [rows]=await db.query("SELECT * FROM pos_paid_sales "+(excluded.length?"WHERE status NOT IN ("+excluded.join(',')+") ":"")+"ORDER BY CASE status WHEN 'review' THEN 0 WHEN 'retry' THEN 1 WHEN 'processing' THEN 2 WHEN 'queued' THEN 3 WHEN 'complete' THEN 4 ELSE 5 END,updated_at DESC LIMIT 100");
  return {sales:rows.map(row=>({...saleStatus(row),payload:parse(row.payload),storeId:row.store_id,createdAt:row.created_at,updatedAt:row.updated_at}))};
}
export async function adminRetryPaidSale(idValue,user,reason) {
  await ensurePaidSales();const id=saleId(idValue);
  if(String(reason||'').trim().length<5)throw failure('Vul de reden voor de hernieuwde poging in.');
  const result=await withSaleLock(id,async()=>{
    const row=await get(id);if(!row)throw failure('Bestelling niet gevonden.',404);
    if(row.status!=='review')throw failure('Alleen bestellingen ter controle kunnen opnieuw worden aangeboden.',409);
    const commands=await coreCommands(id);
    // Check an existing uncertain command by retrying the same key; its
    // stored review/complete state prevents another remote mutation.
    if(commands.some(c=>['pending','processing'].includes(c.status))) {
      // The original command may still complete. Queueing the same ID is safe,
      // but never send a replacement or reset the Core command.
    }
    await db.execute("UPDATE pos_paid_sales SET status='retry',attempts=0,next_attempt_at=?,last_error=? WHERE client_order_id=?",[Date.now(),text('Manager: '+reason),id]);
    await event(id,'admin_retry',user.id,reason);
    return saleStatus(await get(id));
  });
  if(!result)throw failure('Deze bestelling wordt nog verwerkt. Probeer later opnieuw.',409);
  return result;
}
function validateManualItems(payload,items) {
  const next=normalize({...payload,orderItems:items},payload.clientOrderId);
  const cents = n=>Math.round(Number(n)*100);
  if(next.orderItems.some(i=>i.price==null||!Number.isFinite(Number(i.price))||Number(i.price)<0||!Number.isSafeInteger(Number(i.quantity))||Number(i.quantity)<1||
     (!String(i.id).startsWith('custom_')&&!positiveId(i.product_id||i.id))))throw failure('Controleer product-ID, aantal en prijs.');
  const subtotal=next.orderItems.reduce((sum,i)=>sum+cents(i.price)*Number(i.quantity),0);
  const expected=cents(payload.totals?.totalPaid);
  if(!Number.isFinite(expected)||subtotal-cents(payload.totals?.discountAmount||0)-cents(payload.totals?.pointsDiscount||0)!==expected)throw failure('De aangepaste regels moeten exact hetzelfde reeds betaalde totaal behouden.');
  next.totals.subtotal=subtotal/100;return next;
}
export async function adminManualPaidSale(idValue,user,items,reason) {
  await ensurePaidSales();const id=saleId(idValue);
  if(String(reason||'').trim().length<5)throw failure('Vul de reden voor handmatige invoer in.');
  const result=await withSaleLock(id,async()=>{
    const row=await get(id);if(!row)throw failure('Bestelling niet gevonden.',404);
    if(row.status!=='review'||row.woo_order_id)throw failure('Alleen een niet-aangemaakte bestelling ter controle kan handmatig worden ingevoerd.',409);
    const commands=await coreCommands(id),claim=await priorClaim(id);
    // Editing is permitted only for an unsubmitted sale or a trusted Core
    // rejection that occurred before the remote operation could execute.
    if(commands.some(c=>!isSafeCheckoutRejection(c))||claim)throw failure('Er bestaat al een Core-opdracht of checkoutregistratie. Gebruik opnieuw proberen met hetzelfde ID, of koppel de gecontroleerde bestaande WooCommerce-bestelling.',409);
    const next=validateManualItems(parse(row.payload),items);
    await db.execute("UPDATE pos_paid_sales SET payload=?,status='retry',attempts=0,next_attempt_at=?,last_error=? WHERE client_order_id=?",[JSON.stringify(next),Date.now(),text('Handmatige invoer: '+reason),id]);
    await event(id,'manual_entry',user.id,reason);
    return saleStatus(await get(id));
  });
  if(!result)throw failure('Deze bestelling wordt nog verwerkt.',409);return result;
}
export async function adminLinkPaidSale(idValue,user,wooId,reason) {
  await ensurePaidSales();const id=saleId(idValue);
  if(!positiveId(wooId)||String(reason||'').trim().length<5)throw failure('Vul een WooCommerce-order-ID en reden in.');
  const result=await withSaleLock(id,async()=>{
    const row=await get(id);if(!row)throw failure('Bestelling niet gevonden.',404);
    if(row.status!=='review')throw failure('Alleen bestellingen ter controle kunnen worden gekoppeld.',409);
    const commands=await coreCommands(id);
    if(commands.some(c=>['pending','processing'].includes(c.status)))throw failure('De oorspronkelijke Core-opdracht is nog actief. Wacht op bevestiging; maak geen tweede bestelling.',409);
    if(row.woo_order_id&&Number(row.woo_order_id)!==Number(wooId))throw failure('Er is al een ander WooCommerce-order-ID bekend.',409);
    const payload=parse(row.payload);
    const response=await callBdmposWooApi({method:'GET',path:'/orders/'+Number(wooId)});
    const order=response.data;
    const tagged=order?.meta_data?.some(m=>m.key==='_pos_client_order_id'&&String(m.value)===id);
    if(!order?.id||order.status!=='completed'||!Number.isFinite(Number(payload.totals?.totalPaid))||
       Math.round(Number(order.total)*100)!==Math.round(Number(payload.totals.totalPaid)*100)||
       Number(order.customer_id||0)!==Number(payload.customerId||0)||
       order.payment_method!==payload.paymentMethod)throw failure('De WooCommerce-order moet voltooid zijn en hetzelfde betaalde bedrag, klant en betaalmethode hebben.',409);
    const otherTag=order.meta_data?.find(m=>m.key==='_pos_client_order_id'&&String(m.value)!==id);
    if(otherTag)throw failure('Deze WooCommerce-bestelling hoort bij een andere verkoop.',409);
    if(!tagged) {
      // Manual WooCommerce entry is only allowed if there is no evidence an
      // earlier request may have created an order.
      if(commands.some(c=>!isSafeCheckoutRejection(c))||await priorClaim(id))throw failure('Eerdere aanmaak heeft mogelijk effect gehad. Koppel alleen een bestelling met exact het oorspronkelijke POS-ID.',409);
      const notes=await callBdmposWooApi({method:'GET',path:'/orders/'+Number(wooId)+'/notes'});
      if(!Array.isArray(notes.data)||!notes.data.some(n=>n.customer_note===false&&String(n.note||'').trim()==='BDM POS herstel: '+id))throw failure('Voeg eerst een interne WooCommerce-ordernotitie toe met exact: BDM POS herstel: '+id,409);
    }
    const [linked]=await db.execute('SELECT client_order_id FROM pos_paid_sales WHERE woo_order_id=? AND client_order_id<>?',[Number(wooId),id]);
    if(linked.length)throw failure('Deze WooCommerce-bestelling is al gekoppeld.',409);
    // Never mark unresolved loyalty redemption as finished.
    const needsPoints=Number(payload.totals?.pointsUsed||0)>0;
    // Persist both records atomically. A unique Woo ID conflict must not
    // leave a legacy idempotency record pointing to the wrong sale.
    await ensureOrderIdempotencyTable();
    const conn=await db.getConnection();
    try {
      await conn.beginTransaction();
      const [claims]=await conn.execute('SELECT status,woo_order_id FROM pos_order_idempotency WHERE client_order_id=? FOR UPDATE',[id]);
      if(claims[0]?.woo_order_id&&Number(claims[0].woo_order_id)!==Number(wooId))throw failure('De oorspronkelijke checkout is al aan een ander order-ID gekoppeld.',409);
      const [otherClaims]=await conn.execute('SELECT client_order_id FROM pos_order_idempotency WHERE woo_order_id=? AND client_order_id<>? LIMIT 1',[String(wooId),id]);
      if(otherClaims.length)throw failure('Deze WooCommerce-bestelling is al aan een andere verkoop gekoppeld.',409);
      await conn.execute('UPDATE pos_paid_sales SET status=?,woo_order_id=?,points_pending=?,last_error=?,next_attempt_at=0 WHERE client_order_id=?',[needsPoints?'review':'complete',Number(wooId),needsPoints?1:0,needsPoints?'Bestelling gekoppeld; controleer punteninwisseling en probeer uitsluitend de punten opnieuw.':null,id]);
      await conn.execute("INSERT INTO pos_order_idempotency(client_order_id,status,woo_order_id) VALUES (?,'completed',?) ON DUPLICATE KEY UPDATE status='completed',woo_order_id=VALUES(woo_order_id)",[id,String(wooId)]);
      await conn.commit();
    } catch(e) {
      await conn.rollback().catch(()=>{});
      if(e.code==='ER_DUP_ENTRY')throw failure('Deze WooCommerce-bestelling is al gekoppeld.',409);
      throw e;
    } finally {conn.release();}
    await event(id,'manual_link',user.id,'WooCommerce #'+Number(wooId)+': '+reason);
    await invalidateOrderPages().catch(()=>{});
    return saleStatus(await get(id));
  });
  if(!result)throw failure('Deze bestelling wordt nog verwerkt.',409);return result;
}


// Removing a recovery entry is an administrative archive, not a financial
// reversal. Retain the immutable sale ID and original paid-sale payload.
export async function adminArchivePaidSale(idValue,user,reason,confirmed,localPayload) {
  await ensurePaidSales();
  await ensureOrderIdempotencyTable();
  const id=saleId(idValue);
  const explanation=String(reason||'').trim();
  if(confirmed!==true||explanation.length<5||explanation.length>500)throw failure('Bevestig de verwijdering en vul een reden in (5–500 tekens).');
  const result=await withSaleLock(id,async()=>{
    let row=await get(id);
    if(!row) {
      // A paid sale that only exists on this device must first be durably
      // recorded in review, never registered as a fresh queued checkout.
      if(!localPayload||saleId(localPayload.clientOrderId)!==id)throw failure('Bestelling niet gevonden.',404);
      const claim=await priorClaim(id);
      const commands=await coreCommands(id);
      if(claim?.status==='processing'||commands.some(c=>['pending','processing'].includes(c.status)))throw failure('De oorspronkelijke opdracht wordt nog verwerkt. Wacht tot deze klaar is.',409);
      await registerPaidSale(localPayload,user,'Manager heeft verzocht deze lokale verkoop uit Bestelherstel te verwijderen.');
      row=await get(id);
    }
    if(!row)throw failure('Bestelling niet gevonden.',404);
    if(row.status==='archived')return saleStatus(row);
    if(!['review','complete','queued','retry'].includes(row.status))throw failure('Deze bestelling wordt nog verwerkt. Wacht op bevestiging voordat je verwijdert.',409);
    const conn=await db.getConnection();
    try {
      await conn.beginTransaction();
      // Fence older checkout callers too. If one already owns a processing
      // claim, refuse instead of trying to cancel a potentially paid mutation.
      await conn.execute("INSERT IGNORE INTO pos_order_idempotency(client_order_id,status) VALUES (?,'archived')",[id]);
      const [claims]=await conn.execute('SELECT status,woo_order_id FROM pos_order_idempotency WHERE client_order_id=? FOR UPDATE',[id]);
      if(!claims[0]||!['archived','completed'].includes(claims[0].status))throw failure('De oorspronkelijke checkout is nog actief of niet bevestigd. Verwijderen is nu niet mogelijk.',409);
      const commands=await coreCommands(id);
      if(commands.some(c=>['pending','processing'].includes(c.status)))throw failure('Er staat nog een actieve Core-opdracht open. Wacht tot deze klaar is.',409);
      const knownIds=[...new Set([row.woo_order_id,claims[0].woo_order_id,...commands.map(c=>{
        try { const result=parse(c.result);return Number(result?.http_status)>=200&&Number(result?.http_status)<300?result?.data?.id:null; } catch{return null;}
      })].filter(positiveId).map(String))];
      if(knownIds.length) {
        try {
          const [points]=await conn.query(
            "SELECT id FROM pos_core_commands WHERE status IN ('pending','processing') AND action='core.request' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.route')) LIKE '/bdmpos/v1/customers/%/points/transactions' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.body.order_id')) IN (?) LIMIT 1",
            [knownIds]);
          if(points.length)throw failure('Er wordt nog een puntenmutatie voor deze bestelling verwerkt. Probeer later opnieuw.',409);
        } catch(e) { if(e.code!=='ER_NO_SUCH_TABLE')throw e; }
      }
      const [changed]=await conn.execute("UPDATE pos_paid_sales SET status='archived',next_attempt_at=0 WHERE client_order_id=? AND status IN ('review','complete','queued','retry')",[id]);
      if(changed.affectedRows!==1)throw failure('Bestelling is intussen gewijzigd. Ververs het overzicht.',409);
      await conn.execute('INSERT INTO pos_paid_sale_events(client_order_id,event,actor,detail) VALUES (?,?,?,?)',
        [id,'admin_archive',String(user.id).slice(0,50),text('Verwijderd uit Bestelherstel (was '+row.status+'): '+explanation)]);
      await conn.commit();
    } catch(e) {
      await conn.rollback().catch(()=>{});
      throw e;
    } finally {conn.release();}
    return saleStatus(await get(id));
  });
  if(!result)throw failure('Deze bestelling wordt nog verwerkt. Probeer later opnieuw.',409);
  return result;
}
