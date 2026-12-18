import { requireSession } from '../../../lib/session';
import { beginRecoverySession, endRecoverySession, getRecoveryActor, RECOVERY_ROLES } from '../../../lib/recovery-session';

export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store, private');
  if(req.method!=='POST') {
    res.setHeader('Allow','POST');
    return res.status(405).json({success:false,error:'Gebruik POST.'});
  }
  const employee=await requireSession(req,res);
  if(!employee)return;
  try {
    const action=req.body?.action;
    const token=req.headers['x-bdm-recovery-session'];
    if(action==='current') {
      return res.status(200).json({success:true,employee:{id:employee.id,username:employee.username,canManage:RECOVERY_ROLES.includes(String(employee.role||'').toLowerCase())}});
    }
    if(action==='login') {
      const session=await beginRecoverySession(req,employee,req.body);
      return res.status(200).json({success:true,...session});
    }
    if(action==='logout') {
      await endRecoverySession(req,employee,token);
      return res.status(200).json({success:true});
    }
    if(action==='check') {
      const manager=await getRecoveryActor(req,employee,token);
      return res.status(200).json({success:true,manager:{id:manager.id,username:manager.username,role:manager.role}});
    }
    return res.status(400).json({success:false,error:'Onbekende actie.'});
  }catch(e) {
    // Invalid manager credentials must not return 401: the existing global
    // session handler interprets 401 as expiration of the employee login.
    console.warn('[RECOVERY SESSION]',e.code||e.status||'error');
    return res.status(e.status||503).json({success:false,error:e.status?e.message:'De tijdelijke beheersessie is niet bevestigd. Controleer de POS-server.',recoveryExpired:e.code==='RECOVERY_EXPIRED'});
  }
}
