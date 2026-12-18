import { requireSession } from '../../../lib/session';
import { getRecoveryActor, RECOVERY_ROLES } from '../../../lib/recovery-session';
import { listPaidSales, adminRetryPaidSale, adminManualPaidSale, adminLinkPaidSale, adminArchivePaidSale } from '../../../lib/paid-sales';

export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store');
  const scopedToken=req.headers['x-bdm-recovery-session'];
  const employee=await requireSession(req,res,scopedToken!==undefined?{}:{roles:RECOVERY_ROLES});
  if(!employee)return;
  try {
    // The cashier session remains unchanged. This one endpoint alone can
    // resolve a scoped temporary grant into the manager's audited identity.
    const user=scopedToken!==undefined?await getRecoveryActor(req,employee,scopedToken):employee;
    if(req.method==='GET')return res.status(200).json({success:true,...await listPaidSales({id:req.query.id,includeComplete:req.query.complete==='1',archivedOnly:req.query.archived==='1'})});
    if(req.method==='POST') {
      const {action,id,reason,items,wooOrderId,confirmed,localPayload}=req.body||{};
      const sale=action==='retry'?await adminRetryPaidSale(id,user,reason):
        action==='manual'?await adminManualPaidSale(id,user,items,reason):
        action==='link'?await adminLinkPaidSale(id,user,wooOrderId,reason):
        action==='archive'?await adminArchivePaidSale(id,user,reason,confirmed,localPayload):null;
      if(!sale)return res.status(400).json({success:false,error:'Onbekende herstelactie.'});
      return res.status(200).json({success:true,sale});
    }
    res.setHeader('Allow','GET, POST');return res.status(405).json({success:false,error:'Methode niet toegestaan.'});
  } catch(e) {
    console.error('[PAID SALE ADMIN]',e.code||e.status||'error');
    return res.status(e.status||503).json({success:false,error:e.status?e.message:'Herstelactie niet bevestigd. Controleer het overzicht en probeer dezelfde actie later opnieuw.',recoveryExpired:e.code==='RECOVERY_EXPIRED'});
  }
}
