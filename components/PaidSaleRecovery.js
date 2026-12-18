import PosNotice, { PosToast } from './PosNotice';
import { useState, useEffect, useCallback, useRef } from 'react';
import { readSaleQueue, prepareQueuedSales, saleForRegistration, settleQueuedSale, saleKey } from '../lib/pos-sale-queue.mjs';

const labels={queued:'⏳ Ontvangen',processing:'⏳ In verwerking',retry:'⚠️ Automatische retry',review:'❌ Manager / Technische Dienst',complete:'✅ Voltooid',archived:'Verwijderd'};
const money=n=>Number.isFinite(Number(n))&&n!=null?'€ '+Number(n).toFixed(2):'Onbekend';
const payment={cash:'Contant',manual_pin:'Handmatige pin',sumup:'SumUp'};
const stamp=n=>n?new Date(n).toLocaleString('nl-NL'):'—';
const localSale=order=>({clientOrderId:saleKey(order),status:order._posQueueReview?'review':'local',attempts:order._posQueueAttempts||0,error:order._posQueueReview||'Nog niet bevestigd door de POS-server.',payload:order,storeId:order.storeId,createdAt:order.created_at,localOnly:true});

async function requestJson(url,options={}) {
  const res=await fetch(url,{cache:'no-store',...options});
  const data=await res.json().catch(()=>({}));
  if(!res.ok||!data.success)throw Object.assign(new Error(data.error||'HTTP '+res.status),{recoveryExpired:data.recoveryExpired===true});
  return data;
}


export default function PaidSaleRecovery({ recoveryToken = null, onSessionExpired, initialOrderId = null } = {}) {
  const request=useCallback(async(url,options={})=>{
    const scoped=recoveryToken&&/^\/api\/admin\/paid-sales(?:\?|$)/.test(url);
    try {
      return await requestJson(url,{...options,redirect:'error',headers:{...options.headers,...(scoped?{'X-BDM-Recovery-Session':recoveryToken}:{})}});
    } catch(e) {
      if(e.recoveryExpired&&scoped)onSessionExpired?.(recoveryToken);
      throw e;
    }
  },[recoveryToken,onSessionExpired]);
  const post=useCallback((url,body)=>request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),[request]);
  const [sales,setSales]=useState([]),[local,setLocal]=useState([]),[showComplete,setShowComplete]=useState(false),[showArchived,setShowArchived]=useState(false);
  const [error,setError]=useState(''),[message,setMessage]=useState(''),[selected,setSelected]=useState(null);
  const [detail,setDetail]=useState(null),[action,setAction]=useState(''),[reason,setReason]=useState('');
  const [archiveConfirmed,setArchiveConfirmed]=useState(false);
  const [resultNotice,setResultNotice]=useState(null);
  const dismissResultNotice=useCallback(()=>setResultNotice(null),[]);
  const archivedIds=useRef(new Set());
  const [wooOrderId,setWooOrderId]=useState(''),[items,setItems]=useState([]),[busy,setBusy]=useState(false);
  const listInFlight=useRef(false),localInFlight=useRef(false),detailRequest=useRef(0);
  const initialSelection=useRef(null);

  const refresh=useCallback(async()=>{
    if(listInFlight.current)return;
    listInFlight.current=true;
    try {
      const data=await request('/api/admin/paid-sales?complete='+(showComplete?'1':'0')+'&archived='+(showArchived?'1':'0'));
      setSales(data.sales||[]);
      setError('');
    } catch(e){setError(e.message);}
    finally {
      try {setLocal(readSaleQueue(localStorage).map(localSale));}catch(e){setError(e.message);}
      listInFlight.current=false;
    }
  },[showComplete,showArchived,request]);

  const uploadLocal=useCallback(async()=>{
    if(localInFlight.current||navigator.onLine===false)return;
    localInFlight.current=true;
    const run=async()=>{
      try{
        const queue=await prepareQueuedSales(localStorage,navigator.locks);
        for(const order of queue){
          try{
            const data=await post('/api/woocommerce/paid-sales',saleForRegistration(order));
            const sale=data.sale;
            if(sale?.clientOrderId!==saleKey(order))continue;
            if(sale.status==='archived'){archivedIds.current.add(sale.clientOrderId);await settleQueuedSale(localStorage,navigator.locks,sale.clientOrderId,{archived:true});}
            else if(sale.status==='complete'&&sale.wooOrderId)await settleQueuedSale(localStorage,navigator.locks,sale.clientOrderId,{confirmed:true});
            else await settleQueuedSale(localStorage,navigator.locks,sale.clientOrderId,{registered:true,state:sale.status,attempts:sale.attempts,review:sale.status==='review'?(sale.error||'Controle vereist.'):undefined});
          }catch(e){/* Retain local data. The cashier will retry on return. */}
        }
      }finally{await refresh();}
    };
    try{
      if(navigator.locks?.request)await navigator.locks.request('bdmpos-sale-sync-v1',{ifAvailable:true},lock=>lock?run():undefined);
      else await run();
    }finally{localInFlight.current=false;}
  },[refresh,post]);

  useEffect(()=>{
    refresh();uploadLocal();
    const timer=setInterval(refresh,5000),localTimer=setInterval(uploadLocal,15000);
    window.addEventListener('online',uploadLocal);
    return()=>{clearInterval(timer);clearInterval(localTimer);window.removeEventListener('online',uploadLocal);};
  },[refresh,uploadLocal]);

  const select=useCallback(async sale=>{
    const seq=++detailRequest.current;
    setSelected(sale.clientOrderId);setDetail(sale);setAction('');setReason('');setWooOrderId(sale.wooOrderId||'');setMessage('');setArchiveConfirmed(false);setResultNotice(null);
    setItems((sale.payload?.orderItems||[]).map(i=>({...i})));
    if(sale.localOnly)return;
    try{
      const data=await request('/api/admin/paid-sales?id='+encodeURIComponent(sale.clientOrderId));
      if(seq!==detailRequest.current)return;
      setDetail(data.sale);setItems((data.sale.payload?.orderItems||[]).map(i=>({...i})));
    }catch(e){if(seq===detailRequest.current)setMessage({type:'error',text:e.message});}
  },[request]);

  useEffect(()=>{
    if(!initialOrderId||initialSelection.current===initialOrderId)return;
    const sale=sales.find(s=>s.clientOrderId===initialOrderId)||local.find(s=>s.clientOrderId===initialOrderId);
    if(sale){initialSelection.current=initialOrderId;select(sale);}
  },[initialOrderId,sales,local,select]);

  const perform=async()=>{
    if(busy||!detail||!action||reason.trim().length<5||(action==='archive'&&!archiveConfirmed))return;
    setBusy(true);setMessage('');
    try{
      const body={id:detail.clientOrderId,action,reason,items,wooOrderId:Number(wooOrderId)};
      if(action==='archive'){
        body.confirmed=archiveConfirmed;
        if(detail.localOnly)body.localPayload=saleForRegistration(detail.payload).sale;
      }
      const data=await post('/api/admin/paid-sales',body);
      if(action==='archive'){
        if(data.sale?.status!=='archived'||data.sale.clientOrderId!==detail.clientOrderId)throw new Error('Verwijdering is niet bevestigd. Ververs het overzicht.');
        const id=detail.clientOrderId;
        archivedIds.current.add(id);
        setSales(prev=>prev.filter(sale=>sale.clientOrderId!==id));
        setLocal(prev=>prev.filter(sale=>sale.clientOrderId!==id));
        setDetail(null);setSelected(null);setAction('');setReason('');setArchiveConfirmed(false);
        try{
          await settleQueuedSale(localStorage,navigator.locks,id,{archived:true});
          setResultNotice({type:'success',message:'Bestelling verwijderd uit Bestelherstel. De administratie blijft bewaard.'});
        }catch(e){
          setResultNotice({type:'warning',message:'Bestelling op de server verwijderd. De lokale kopie wordt bij de volgende synchronisatie opgeruimd.'});
        }
        await refresh();
        return;
      }
      setMessage({type:data.sale.status==='review'?'warning':'success',text:data.sale.status==='complete'?'WooCommerce-bestelling gecontroleerd en gekoppeld.':'Herstelactie opgeslagen. Controleer de actuele status van de verkoop.'});
      setAction('');setReason('');
      const updated=await request('/api/admin/paid-sales?id='+encodeURIComponent(detail.clientOrderId));
      setDetail(updated.sale);
      await refresh();await uploadLocal();
    }catch(e){setMessage({type:'error',text:e.message});}
    finally{setBusy(false);}
  };
  const ids=new Set(sales.map(s=>s.clientOrderId));
  const visible=showArchived?sales.filter(s=>s.status==='archived'):[
    ...sales.filter(s=>s.status!=='archived'&&!archivedIds.current.has(s.clientOrderId)),
    ...local.filter(s=>!ids.has(s.clientOrderId)&&!archivedIds.current.has(s.clientOrderId)&&(!s.payload._posQueueRegistered||!showComplete))
  ];
  const reviews=visible.filter(s=>s.status==='review').length;
  const itemChange=(index,patch)=>setItems(prev=>prev.map((item,i)=>i===index?{...item,...patch}:item));
  const detailPayload=detail?.payload||{};
  return <section className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><h2 className="text-xl font-black">Bestelherstel</h2><p className="text-xs text-gray-600">Betaalde verkopen die nog niet zijn bevestigd door WooCommerce. Nooit opnieuw betalen.</p></div>
      <button onClick={()=>{refresh();uploadLocal();}} className="bg-black text-white rounded px-4 py-2 text-sm font-bold">Verversen</button>
    </div>
    <div className="flex flex-wrap gap-3 text-sm"><span className="bg-gray-100 rounded px-3 py-2">{visible.length} in overzicht</span><span className="bg-red-100 text-red-800 rounded px-3 py-2">{reviews} ter controle</span><label className="flex gap-2 items-center"><input type="checkbox" checked={showComplete} disabled={showArchived||busy} onChange={e=>setShowComplete(e.target.checked)}/> Ook voltooide verkopen</label><label className="flex gap-2 items-center"><input type="checkbox" checked={showArchived} disabled={busy} onChange={e=>{setShowArchived(e.target.checked);setDetail(null);setSelected(null);setAction('');detailRequest.current++;}}/> Verwijderde verkopen tonen</label></div>
    {error&&<PosNotice type="error">{error}</PosNotice>}
    <PosToast notice={resultNotice} onDismiss={dismissResultNotice} />
    <p className="text-xs text-gray-600">De server probeert tijdelijke fouten maximaal vijf keer, met oplopende wachttijden. Een onzekere uitkomst wordt direct geblokkeerd voor controle. Lokale verkopen zonder serververbinding zijn alleen zichtbaar op het oorspronkelijke apparaat.</p>
    {!visible.length&&<div className="border rounded p-5 text-gray-600">{showArchived?'Geen verwijderde verkopen gevonden.':'Geen openstaande betaalde bestellingen gevonden.'}</div>}
    <div className="space-y-2">{visible.map(s=><button type="button" key={s.clientOrderId} disabled={busy} onClick={()=>select(s)} className={'w-full text-left border rounded-lg p-3 '+(selected===s.clientOrderId?'border-black bg-gray-50':'bg-white')}>
      <div className="flex flex-wrap justify-between gap-2"><strong>{money(s.payload?.totals?.totalPaid)}</strong><span className={s.status==='review'?'text-red-700 font-bold':'text-gray-700'}>{s.localOnly?'Lokaal — ':''}{labels[s.status]||'Nog niet ontvangen'}</span></div>
      <div className="text-xs text-gray-600">{payment[s.payload?.paymentMethod]||s.payload?.paymentMethod} · Filiaal {s.storeId} · {stamp(s.payload?.created_at||s.createdAt)}</div>
      <div className="text-sm">{(s.payload?.orderItems||[]).map(i=>i.quantity+'× '+(i.name||i.title||i.id)).join(', ')}</div>
      <div className="text-xs text-gray-600">Pogingen: {s.attempts}/5 {s.wooOrderId?' · WooCommerce #'+s.wooOrderId:''}</div>
      {s.error&&<p className={'text-xs mt-1 break-words '+(s.status==='review'?'text-red-800':'text-yellow-800')}>{s.status==='review'?'❌':'⚠️'} {s.error}</p>}
    </button>)}</div>
    {detail&&<div className="border-2 border-gray-300 rounded-lg p-4 space-y-3">
      <div className="flex justify-between gap-2"><h3 className="font-bold text-base">Verkoopdetails</h3><button disabled={busy} onClick={()=>{detailRequest.current++;setDetail(null);setSelected(null);setAction('');}} className="underline text-sm">Sluiten</button></div>
      <p className="text-xs break-all">POS-ID: {detail.clientOrderId}</p>
      <p className="text-sm">Status: <strong>{labels[detail.status]||'Lokaal'}</strong> · {detail.attempts}/5 pogingen ({detail.totalAttempts??detail.attempts} totaal)</p>
      <div className="grid grid-cols-2 gap-2 text-sm"><div>Filiaal: {detail.storeId}</div><div>Medewerker: {detailPayload.cashierId||'Onbekend'}</div><div>Klant: {detailPayload.customerId||'Geen'}</div><div>{payment[detailPayload.paymentMethod]||detailPayload.paymentMethod}</div><div>Betaald: <strong>{money(detailPayload.totals?.totalPaid)}</strong></div><div>Korting: {money(Number(detailPayload.totals?.discountAmount||0)+Number(detailPayload.totals?.pointsDiscount||0))}</div><div>Punten gebruikt: {detailPayload.totals?.pointsUsed||0}</div>{detail.wooOrderId&&<div>WooCommerce #{detail.wooOrderId}</div>}</div>
      <div className="overflow-x-auto"><table className="w-full text-sm"><thead className="text-left bg-gray-100"><tr><th className="p-2">Artikel</th><th className="p-2">Aantal</th><th className="p-2">Prijs/st.</th></tr></thead><tbody>{(detailPayload.orderItems||[]).map((i,n)=><tr className="border-b" key={n}><td className="p-2">{i.name||i.title||i.id}<div className="text-xs text-gray-500">Product {i.product_id||i.id}{i.variation_id?' / variant '+i.variation_id:''}</div></td><td className="p-2">{i.quantity}</td><td className="p-2">{money(i.price)}</td></tr>)}</tbody></table></div>
      {detail.error&&<PosNotice type={detail.status==='review'?'error':'warning'} title="Laatste melding">{detail.error}</PosNotice>}
      {detail.coreCommands?.length>0&&<div className="text-xs space-y-1"><strong>Core-opdrachten</strong>{detail.coreCommands.map(c=><p key={c.id} className="break-all">{c.status} · {c.attempts} poging(en){c.safeRejected?' · vóór uitvoering geweigerd':''}{c.error?' · '+c.error:''}</p>)}</div>}
      {detail.history?.length>0&&<details className="text-xs"><summary className="font-bold cursor-pointer">Pogingen en herstelgeschiedenis</summary>{detail.history.map((h,n)=><p key={n} className="border-b py-1 break-words">{stamp(h.created_at)} · {h.actor} · {h.detail}</p>)}</details>}
      {detail.originalPayload&&JSON.stringify(detail.originalPayload)!==JSON.stringify(detail.payload)&&<details className="text-xs"><summary className="font-bold">Oorspronkelijk gekocht</summary>{detail.originalPayload.orderItems?.map((i,n)=><p key={n}>{i.quantity}× {i.name} — {money(i.price)}</p>)}</details>}
      {detail.localOnly?<button disabled={busy} onClick={async()=>{await uploadLocal();setMessage({type:'warning',text:'Lokale verkoop aangeboden. Ververs en open de serverregistratie zodra deze beschikbaar is.'});}} className="bg-black text-white rounded px-3 py-2 text-sm">Lokaal opnieuw aanbieden</button>:detail.status==='review'&&<div className="flex flex-wrap gap-2">
        <button disabled={busy} onClick={()=>setAction('retry')} className="bg-blue-700 text-white rounded px-3 py-2 text-sm">Opnieuw proberen</button>
        {!detail.wooOrderId&&(!detail.coreCommands?.length||detail.coreCommands.every(c=>c.safeRejected))&&<button disabled={busy} onClick={()=>setAction('manual')} className="bg-gray-800 text-white rounded px-3 py-2 text-sm">Handmatig toevoegen</button>}
        <button disabled={busy} onClick={()=>setAction('link')} className="border border-gray-600 rounded px-3 py-2 text-sm">Handmatig / bestaande order koppelen</button>
      </div>}
      {detail.status==='archived'&&<PosNotice type="warning" title="Verwijderd uit Bestelherstel">De verkoop en herstelgeschiedenis zijn alleen nog ter inzage. Er worden geen nieuwe pogingen gedaan.</PosNotice>}
      {detail.status!=='archived'&&detail.status!=='processing'&&<button type="button" disabled={busy} onClick={()=>{setAction('archive');setReason('');setArchiveConfirmed(false);}} className="bg-red-700 hover:bg-red-800 disabled:bg-gray-400 text-white rounded px-3 py-2 text-sm font-bold">Verwijderen</button>}
      {action&&<div className="bg-gray-50 border rounded p-3 space-y-3">
        {action==='archive'&&<div className="space-y-3">
          <PosNotice type="warning" title="Bestelling verwijderen">Deze betaalde verkoop verdwijnt uit Bestelherstel en nieuwe automatische pogingen stoppen. Dit verwijdert geen WooCommerce-bestelling en voert geen terugbetaling uit. Verwijder alleen een testverkoop of een verkoop waarvan je de administratieve afhandeling hebt gecontroleerd.</PosNotice>
          <label className="flex items-start gap-2 text-sm font-semibold"><input type="checkbox" className="mt-1 shrink-0" checked={archiveConfirmed} disabled={busy} onChange={e=>setArchiveConfirmed(e.target.checked)}/> Ik heb de bestelling en eventuele betaling gecontroleerd en wil deze uit Bestelherstel verwijderen.</label>
        </div>}
        {action==='retry'&&<p className="text-sm">Dezelfde bestelling en hetzelfde ID worden opnieuw aangeboden. Een onzekere Core-mutatie wordt niet blind opnieuw uitgevoerd.</p>}
        {action==='manual'&&<><p className="text-sm">Corrigeer de verkoopregels en voeg de reeds betaalde verkoop toe met hetzelfde POS-ID. Het betaalde totaal blijft gelijk. Alleen mogelijk als geen eerdere aanmaak is uitgevoerd of Core aantoonbaar vóór uitvoering heeft geweigerd.</p>
          {items.map((item,i)=><div key={i} className="grid grid-cols-2 gap-2 border rounded p-2 text-xs">
            <label className="col-span-2">Naam<input className="block border p-1 w-full" value={item.name||''} onChange={e=>itemChange(i,{name:e.target.value})}/></label>
            <label>Product-ID (0 = eigen artikel)<input className="block border p-1 w-full" type="number" min="0" value={String(item.id).startsWith('custom_')?0:item.product_id||item.id} onChange={e=>{const value=Number(e.target.value);itemChange(i,{id:value>0?String(value):'custom_recovery_'+i,product_id:value,variation_id:0});}}/></label>
            <label>Variant-ID<input className="block border p-1 w-full" type="number" min="0" value={item.variation_id||0} onChange={e=>itemChange(i,{variation_id:Number(e.target.value)})}/></label>
            <label>Aantal<input className="block border p-1 w-full" type="number" min="1" value={item.quantity} onChange={e=>itemChange(i,{quantity:Number(e.target.value)})}/></label>
            <label>Prijs/st.<input className="block border p-1 w-full" type="number" step="0.01" min="0" value={item.price} onChange={e=>itemChange(i,{price:Number(e.target.value)})}/></label>
            <button type="button" className="text-red-700 underline text-left" onClick={()=>setItems(prev=>prev.filter((_,n)=>n!==i))}>Regel verwijderen</button>
          </div>)}
          <button type="button" className="underline text-sm" onClick={()=>setItems(prev=>[...prev,{id:'custom_recovery_'+Date.now(),product_id:0,variation_id:0,name:'',price:0,quantity:1}])}>+ Regel toevoegen</button>
        </>}
        {action==='link'&&<><p className="text-sm">Controleer eerst WooCommerce en de oorspronkelijke Core-opdracht. Maak nooit een tweede bestelling aan bij een onzekere uitkomst. Een bestaande bestelling moet hetzelfde POS-ID, betaalde bedrag, klant en betaalmethode hebben. Alleen als aantoonbaar nog niets verstuurd is, kun je in WooCommerce handmatig een reeds betaalde order toevoegen met onderstaande interne notitie.</p>
          <div className="text-xs break-all bg-white border p-2">BDM POS herstel: {detail.clientOrderId}</div>
          <label className="block text-sm">WooCommerce order-ID<input className="block w-full border rounded p-2" value={wooOrderId} onChange={e=>setWooOrderId(e.target.value)} type="number" min="1"/></label>
        </>}
        <label className="block text-sm font-bold">{action==='archive'?'Reden voor verwijdering':'Reden voor herstel'}<textarea className="block w-full border rounded p-2 font-normal" value={reason} onChange={e=>setReason(e.target.value)} maxLength={500} placeholder="Wat is gecontroleerd of aangepast?"/></label>
        <div className="flex gap-2"><button disabled={busy||reason.trim().length<5||(action==='manual'&&!items.length)||(action==='link'&&!Number(wooOrderId))||(action==='archive'&&!archiveConfirmed)} onClick={perform} className={(action==='archive'?'bg-red-700':'bg-black')+' disabled:bg-gray-400 rounded text-white px-3 py-2 text-sm'}>{busy?'Bezig…':action==='archive'?'Bevestig verwijderen':'Bevestig herstelactie'}</button><button disabled={busy} onClick={()=>setAction('')} className="underline text-sm">Annuleren</button></div>
      </div>}
      {message&&<PosNotice type={message.type}>{message.text}</PosNotice>}
    </div>}
  </section>;
}
