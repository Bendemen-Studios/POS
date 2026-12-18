import { useState, useEffect, useRef, useCallback } from 'react';
import { useRouter } from 'next/router';
import PaidSaleRecovery from '../components/PaidSaleRecovery';
import PosNotice from '../components/PosNotice';
import ConnectionStatus from '../components/ConnectionStatus';

async function sessionRequest(action,values={},token=null,timeout=15000) {
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeout);
  try {
    const res=await fetch('/api/auth/recovery-session',{
      method:'POST',cache:'no-store',redirect:'error',keepalive:action==='logout',
      signal:controller.signal,
      headers:{'Content-Type':'application/json',...(token?{'X-BDM-Recovery-Session':token}:{})},
      body:JSON.stringify({action,...values})
    });
    const data=await res.json().catch(()=>({}));
    if(!res.ok||!data.success)throw new Error(data.error||'De POS-server heeft de beheersessie niet bevestigd.');
    return data;
  } finally {clearTimeout(timer);}
}

function revoke(token) {
  if(!token)return Promise.resolve();
  return sessionRequest('logout',{},token,3500).catch(()=>{});
}

export default function TemporaryRecoveryPage() {
  const router=useRouter();
  const [employee,setEmployee]=useState(null);
  const [checking,setChecking]=useState(true);
  const [username,setUsername]=useState('');
  const [password,setPassword]=useState('');
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(false);
  const [leaving,setLeaving]=useState(false);
  const [grant,setGrant]=useState(null);
  const active=useRef(false);
  const generation=useRef(0);
  const grantRef=useRef(null);
  const employeeToken=useRef(null);
  const leaveRef=useRef(false);

  const clearGrant=useCallback(()=>{
    const current=grantRef.current;
    grantRef.current=null;
    generation.current++;
    return current;
  },[]);

  const expire=useCallback(token=>{
    if(token&&grantRef.current?.token!==token)return;
    const current=clearGrant();
    setGrant(null);setPassword('');setLoading(false);
    setError('De tijdelijke beheersessie is afgelopen. Meld opnieuw aan of ga terug naar de kassa.');
    if(current)void revoke(current.token);
  },[clearGrant]);

  useEffect(()=>{
    active.current=true;
    employeeToken.current=localStorage.getItem('pos_token');
    const checkGeneration=++generation.current;
    if(!employeeToken.current){router.replace('/login');return;}
    sessionRequest('current').then(data=>{
      if(active.current&&generation.current===checkGeneration)setEmployee(data.employee);
    }).catch(e=>{
      if(active.current&&generation.current===checkGeneration)setError('De kassasessie kan niet online worden gecontroleerd. '+e.message);
    }).finally(()=>{
      if(active.current&&generation.current===checkGeneration)setChecking(false);
    });
    const onLeave=()=>{
      const current=clearGrant();
      if(current)void revoke(current.token);
      setGrant(null);setPassword('');setLoading(false);
    };
    const onPageShow=event=>{
      if(event.persisted){onLeave();setGrant(null);setPassword('');setLoading(false);}
    };
    const onStorage=event=>{
      if((event.key==='pos_token'||event.key===null)&&localStorage.getItem('pos_token')!==employeeToken.current){
        onLeave();setGrant(null);setPassword('');setLeaving(true);void router.replace('/');
      }
    };
    window.addEventListener('pagehide',onLeave);
    window.addEventListener('pageshow',onPageShow);
    window.addEventListener('storage',onStorage);
    router.events.on('routeChangeStart',onLeave);
    return()=>{
      active.current=false;
      const current=clearGrant();
      if(current)void revoke(current.token);
      window.removeEventListener('pagehide',onLeave);
      window.removeEventListener('pageshow',onPageShow);
      window.removeEventListener('storage',onStorage);
      router.events.off('routeChangeStart',onLeave);
    };
  },[router,clearGrant]);

  useEffect(()=>{
    if(!grant)return;
    const remaining=Math.max(0,grant.expiresAt-Date.now());
    const timer=setTimeout(()=>expire(grant.token),remaining);
    return()=>clearTimeout(timer);
  },[grant,expire]);

  const signIn=async event=>{
    event.preventDefault();
    if(loading||leaving||!employee||!username.trim()||!password)return;
    const id=++generation.current;
    const enteredPassword=password;
    setPassword('');setLoading(true);setError('');
    try{
      const data=await sessionRequest('login',{username:username.trim(),password:enteredPassword});
      if(!data.token||!Number.isFinite(data.expiresAt)||data.expiresAt<=Date.now())throw new Error('Ongeldige tijdelijke beheersessie.');
      if(!active.current||generation.current!==id||leaveRef.current||localStorage.getItem('pos_token')!==employeeToken.current){
        void revoke(data.token);
        return;
      }
      const next={token:data.token,expiresAt:data.expiresAt,manager:data.manager};
      grantRef.current=next;
      setGrant(next);setUsername('');
    }catch(e){
      if(active.current&&generation.current===id)setError(e.message||'Inloggen mislukt.');
    }finally{
      if(active.current&&generation.current===id)setLoading(false);
    }
  };

  const returnToTill=async()=>{
    if(leaveRef.current)return;
    leaveRef.current=true;setLeaving(true);setPassword('');
    const current=clearGrant();setGrant(null);
    if(current)await revoke(current.token);
    await router.replace('/');
  };

  // The token is held only in this page's memory. Neither the employee's
  // pos_user/pos_token nor offline password cache is changed.
  const allowed=!leaving&&employee&&(employee.canManage||grant);
  const orderId=typeof router.query.order==='string'?router.query.order.slice(0,128):null;
  return <main className="min-h-screen bg-gray-100">
    <header className="bg-black text-white p-4 flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-xl font-black">BDM POS // Bestelherstel</h1><p className="text-xs text-gray-300">Tijdelijke beheeromgeving</p></div>
      <button type="button" disabled={leaving} onClick={returnToTill} className="bg-red-700 hover:bg-red-800 disabled:opacity-60 rounded px-4 py-3 text-sm font-bold">{leaving?'Terug naar kassa…':grant?'Beheerder uitloggen en terug naar kassa':'Terug naar kassa'}</button>
    </header>
    <div className="max-w-5xl mx-auto p-4 space-y-4">
      <ConnectionStatus />
      {employee&&<p className="text-sm text-gray-700">Kassasessie: <strong>{employee.username}</strong> — blijft ingelogd.</p>}
      {error&&<PosNotice type="error" onDismiss={()=>setError('')}>{error}</PosNotice>}
      {checking&&!leaving&&<p role="status" className="bg-white rounded p-4 font-semibold">Kassasessie controleren…</p>}
      {!checking&&!leaving&&!employee&&<PosNotice type="warning">Tijdelijke beheerlogin vereist een bereikbare POS-server en een geldige kassasessie. Keer terug naar de kassa; de bestelling blijft bewaard.</PosNotice>}
      {allowed?<section className="bg-white rounded-lg shadow-sm p-4 space-y-4">
        <PosNotice type="success" title="Beheerder aangemeld">{grant?grant.manager?.username:employee.username} — alleen Bestelherstel in deze tijdelijke pagina.{grant?' Geldig tot '+new Date(grant.expiresAt).toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit'})+'.':''}</PosNotice>
        <PaidSaleRecovery key={grant?.expiresAt||'existing-admin'} recoveryToken={grant?.token||null} onSessionExpired={expire} initialOrderId={orderId}/>
      </section>:!checking&&!leaving&&employee&&<section className="bg-white border rounded-lg shadow-sm p-5 max-w-md mx-auto space-y-4">
        <h2 className="text-lg font-black">Manager / Technische Dienst aanmelden</h2>
        <p className="text-sm text-gray-700">Laat een bevoegde medewerker met zijn eigen POS-inloggegevens aanmelden. De tijdelijke toegang is maximaal 15 minuten geldig en geldt alleen voor Bestelherstel.</p>
        <form autoComplete="off" onSubmit={signIn} className="space-y-4">
          <label className="block text-sm font-bold">Gebruikersnaam<input className="block w-full border rounded p-3 mt-1 font-normal" autoComplete="off" value={username} maxLength={50} required onChange={e=>setUsername(e.target.value)} disabled={loading}/></label>
          <label className="block text-sm font-bold">Wachtwoord<input className="block w-full border rounded p-3 mt-1 font-normal" type="password" autoComplete="off" value={password} maxLength={256} required onChange={e=>setPassword(e.target.value)} disabled={loading}/></label>
          <button type="submit" disabled={loading} className="w-full bg-black text-white rounded p-3 font-bold disabled:opacity-50">{loading?'Inloggen…':'Inloggen voor Bestelherstel'}</button>
        </form>
      </section>}
    </div>
  </main>;
}
