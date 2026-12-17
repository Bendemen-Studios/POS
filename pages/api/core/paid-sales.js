import { timingSafeEqual } from 'crypto';
import { processNextPaidSale } from '../../../lib/paid-sales';

export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store');
  const expected=Buffer.from(process.env.BDMPOS_CORE_SECRET||'');
  const supplied=Buffer.from(String(req.headers['x-bdm-pos-secret']||''));
  if(expected.length<32||supplied.length!==expected.length||!timingSafeEqual(expected,supplied))return res.status(401).json({success:false,error:'Unauthorized'});
  if(req.method!=='POST') {res.setHeader('Allow','POST');return res.status(405).json({success:false,error:'Gebruik POST.'});}
  try {
    const result=await processNextPaidSale();
    return res.status(200).json({success:true,...result});
  } catch(e) {
    console.error('[PAID SALE RUNNER]',e.code||'error');
    return res.status(503).json({success:false,error:'Paid sale runner unavailable'});
  }
}
