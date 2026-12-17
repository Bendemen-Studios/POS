import { requireSession, requireStoreAccess } from '../../../lib/session';
import { registerPaidSale } from '../../../lib/paid-sales';

export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='POST') {res.setHeader('Allow','POST');return res.status(405).json({success:false,error:'Gebruik POST.'});}
  const user=await requireSession(req,res);if(!user)return;
  const payload=req.body?.sale;
  if(!requireStoreAccess(req,res,payload?.storeId))return;
  try {
    const sale=await registerPaidSale(payload,user,req.body?.localReview);
    return res.status(200).json({success:true,sale});
  } catch(e) {
    console.error('[PAID SALE REGISTER]',e.code||e.status||'error');
    return res.status(e.status||503).json({success:false,error:e.status?e.message:'Betaalde bestelling kon nog niet op de POS-server worden geregistreerd. De lokale kopie blijft behouden.'});
  }
}
