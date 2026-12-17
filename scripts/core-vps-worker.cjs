'use strict';

// VPS-side executor. WordPress still performs the actual WooCommerce REST
// operation; only polling, scheduling and retries move off WP-Cron.
// Refuse to claim work unless the authenticated Core endpoint is reachable.
const { loadEnvConfig } = require('@next/env');
const axios = require('axios');
const https = require('https');
loadEnvConfig(process.cwd(), false);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const lane = process.env.BDMPOS_WORKER_LANE || 'read';
const secret = String(process.env.BDMPOS_CORE_SECRET || '');
if (!['read','write'].includes(lane) || secret.length < 32) {
  console.error('Core worker: invalid lane or missing Core secret.');
  process.exit(1);
}
function coreBase(raw) {
  const u = new URL(String(raw || '').trim());
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new Error('Core URL must be HTTPS without credentials or query.');
  let p = u.pathname.replace(/\/+$/, '');
  if (!/\/wp-json\/bdmpos\/v1$/i.test(p)) p += /\/wp-json$/i.test(p) ? '/bdmpos/v1' : '/wp-json/bdmpos/v1';
  return u.origin + p;
}
const core = coreBase(process.env.BDMPOS_CORE_URL);
const headers = {'X-BDM-POS-Secret':secret,Accept:'application/json','Content-Type':'application/json','User-Agent':'BDM-POS-VPS-Worker/1.0'};
const remote = axios.create({
  headers, timeout:60000, maxRedirects:0, maxContentLength:6*1024*1024,
  httpsAgent:new https.Agent({keepAlive:true,...(process.env.WOOCOMMERCE_LOCAL_ADDRESS?{localAddress:process.env.WOOCOMMERCE_LOCAL_ADDRESS.trim()}: {})}),
  validateStatus:()=>true
});
const local = axios.create({headers,timeout:6000,maxRedirects:0,proxy:false,maxBodyLength:8*1024*1024});
const endpoints=['http://127.0.0.1:3000/api/core/commands','http://127.0.0.1:3001/api/core/commands'];
let stopping=false, activeEndpoint=0, healthyUntil=0, queueVerified=false;
process.on('SIGINT',()=>{stopping=true;});
process.on('SIGTERM',()=>{stopping=true;});

function isRead(payload) {
  return payload.route==='/bdmpos/v1/woocommerce' ? payload.method==='POST' && String(payload.body?.method||'').toUpperCase()==='GET' : payload.method==='GET';
}
async function checkCore() {
  const response=await remote.get(core+'/health',{timeout:10000});
  if(response.status!==200 || response.data?.success!==true || response.data.service!=='bdmpos-core') throw new Error('Authenticated WordPress Core health check failed (HTTP '+response.status+').');
  healthyUntil=Date.now()+30000+Math.floor(Math.random()*15000);
  return response.data.version || 'unknown';
}
async function probeEndpoint(i) {
  const r=await local.get(endpoints[i],{params:{action:'probe'}});
  return r.data?.authenticated===true && r.data.worker_lanes===1;
}
async function probeQueue() {
  for (let offset=0;offset<endpoints.length;offset++) {
    const i=(activeEndpoint+offset)%endpoints.length;
    try {
      if(await probeEndpoint(i)) {activeEndpoint=i;queueVerified=true;return;}
    } catch (_) {}
  }
  throw new Error('Neither local POS command endpoint supports VPS worker lanes. Update both POS instances first.');
}
async function pull() {
  try {
    const r=await local.get(endpoints[activeEndpoint],{params:{action:'pull',lane}});
    if(r.data?.success!==true || !Array.isArray(r.data.commands) || r.data.commands.length>1) throw new Error('Unexpected POS claim response; both POS instances need the new queue code.');
    return r.data.commands[0];
  } catch(e) {
    // A lost claim response could already have reserved a command. Do not
    // immediately replay the claim against the other POS instance.
    activeEndpoint=(activeEndpoint+1)%endpoints.length;
    queueVerified=false;
    throw e;
  }
}
async function acknowledge(command,ack) {
  const body={command_id:command.command_id,attempt:command.attempt,...ack};
  for(let i=0;i<4;i++) {
    try {
      const endpoint=(activeEndpoint+i)%endpoints.length;
      if(!await probeEndpoint(endpoint))continue;
      const r=await local.post(endpoints[endpoint],body,{params:{action:'ack'}});
      if(r.data?.success===true)return true;
    } catch (_) {}
    await sleep(1000);
  }
  console.error('Core worker: ACK not confirmed for '+command.command_id+'; command is not executed again by this worker.');
  return false;
}
async function execute(command) {
  let payload;
  try {
    payload=typeof command.payload==='string'?JSON.parse(command.payload):command.payload;
    if(command.action!=='core.request' || !Number.isSafeInteger(Number(command.attempt)) ||
       !/^\/bdmpos\/v1\/[a-zA-Z0-9_/-]+$/.test(payload?.route||'') ||
       !['GET','POST','PUT','PATCH','DELETE'].includes(payload?.method) ||
       isRead(payload)!==(lane==='read')) throw new Error('Invalid command or worker lane');
  } catch (_) {
    await acknowledge(command,{success:false,review:lane==='write',error:'Invalid command or lane; no remote request sent.'});
    return;
  }
  const read=isRead(payload);
  let result;
  try {
    const r=await remote.request({
      method:payload.method,
      url:core+payload.route.slice('/bdmpos/v1'.length),
      params:payload.params||{},
      ...(['POST','PUT','PATCH','DELETE'].includes(payload.method)?{data:payload.body||{}}:{})
    });
    if(!r.data || typeof r.data!=='object') throw new Error('Non-JSON Core response');
    const forwarded={};
    for(const key of ['x-wp-total','x-wp-totalpages','link']) if(r.headers[key]!=null)forwarded[key]=r.headers[key];
    result={http_status:r.status,data:r.data,headers:forwarded};
    if(!read && (r.status>=500 || r.status===409 || (r.status>=200 && r.status<300 && r.data.success!==true))) {
      await acknowledge(command,{success:false,review:true,result,error:'WooCommerce mutation outcome uncertain; verify before retrying.'});
      return;
    }
  } catch (_) {
    healthyUntil=0;
    await acknowledge(command,{success:false,review:!read,error:read?'Direct Core read failed.':'Direct Core write not confirmed; verify before retrying.'});
    return;
  }
  await acknowledge(command,{success:true,result});
}
// The write worker also drives the durable paid-sale outbox. Its runner
// request must never block the worker's regular Core claim loop: the runner
// waits for this very worker to finish the WooCommerce command.
let paidSaleRun=null, nextPaidSaleRun=0;
function kickPaidSaleRunner() {
  if(lane!=='write'||stopping||paidSaleRun||Date.now()<nextPaidSaleRun)return;
  nextPaidSaleRun=Date.now()+5000;
  const url=endpoints[activeEndpoint].replace('/api/core/commands','/api/core/paid-sales');
  paidSaleRun=local.post(url,{}, {timeout:300000})
    .catch(e=>{ if(e.response?.status!==404)console.warn('Paid sale runner unavailable ('+(e.code||'unknown')+').'); })
    .finally(()=>{paidSaleRun=null;});
}

async function main() {
  await probeQueue();
  const version=await checkCore();
  console.log('Core worker: queue reachable; authenticated Core '+version+'; lane='+lane);
  if(process.argv.includes('--check'))return;
  let idleDelay = lane==='write' ? 500 : 1000;
  while(!stopping) {
    kickPaidSaleRunner();
    try {
      if(Date.now()>=healthyUntil)await checkCore();
      if(!queueVerified)await probeQueue();
      if(stopping)break;
      const command=await pull();
      if(command) {
        idleDelay = lane==='write' ? 500 : 1000;
        await execute(command);
      } else {
        // Keep checkout response time short; idle readers gradually back off.
        await sleep(idleDelay+Math.floor(Math.random()*500));
        idleDelay = Math.min(lane==='write'?1000:8000, idleDelay*2);
      }
    } catch(e) {
      // Do not leak URLs containing secrets, response bodies or customer data.
      console.warn('Core worker: waiting for connection or queue ('+(e.code||'unavailable')+'). WordPress fallback remains available.');
      healthyUntil=0;
      await sleep(10000);
    }
  }
  console.log('Core worker stopped safely.');
}
main().catch(e=>{console.error('Core worker preflight failed: '+(e.code||e.message||'connection unavailable'));process.exitCode=1;});
