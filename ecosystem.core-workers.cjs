'use strict';
const n=Number(process.env.BDMPOS_VPS_WORKERS||3);
if(!Number.isInteger(n)||n<2||n>15)throw new Error('BDMPOS_VPS_WORKERS must be 2–15.');
module.exports={apps:Array.from({length:n},(_,i)=>({
  name:i===0?'bdmpos-core-write':'bdmpos-core-read-'+i,
  cwd:__dirname,
  script:'scripts/core-vps-worker.cjs',
  interpreter:'node',
  node_args:'--max-old-space-size=384',
  exec_mode:'fork',
  instances:1,
  max_memory_restart:'512M',
  kill_timeout:130000,
  restart_delay:10000,
  max_restarts:5,
  min_uptime:'30s',
  autorestart:true,
  time:true,
  env:{NODE_ENV:'production',BDMPOS_WORKER_LANE:i===0?'write':'read'}
}))};
