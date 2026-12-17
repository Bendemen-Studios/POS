import { invalidateOrderPages } from '../../../lib/order-page-cache';
import { createHash } from 'crypto';
import { requireSession } from '../../../lib/session';
import { correctBdmposOrder } from '../../../lib/bdmpos-core';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  const user = await requireSession(req, res, { roles: ['admin', 'super_admin', 'administrator'] });
  if (!user) return;
  if (!['GET', 'POST'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ success: false, error: 'Ongeldige methode.' });
  }
  const id = Number(req.method === 'GET' ? req.query.id : req.body?.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'Ongeldig bestelnummer.' });
  try {
    let body;
    if (req.method === 'POST') {
      const { version, reason, lines, fees, points_redeemed } = req.body || {};
      if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version) || typeof reason !== 'string' || !reason.trim() || reason.length > 500 || !Array.isArray(lines) || lines.length > 200 || !Array.isArray(fees) || fees.length > 100 || !Number.isSafeInteger(points_redeemed) || points_redeemed < 0 || points_redeemed > 1000000) {
        return res.status(400).json({ success: false, error: 'Ongeldige correctie.' });
      }
      const normalized = lines.map(row => ({ id: row?.id, product_id: row?.product_id, variation_id: row?.variation_id, quantity: row?.quantity, total: row?.total }));
      if (normalized.some(row => !['id','product_id','variation_id','quantity'].every(key => Number.isSafeInteger(row[key]) && row[key] >= 0) || row.quantity < 1 || typeof row.total !== 'string' || !/^\d{1,8}(?:\.\d{1,2})?$/.test(row.total))) {
        return res.status(400).json({ success: false, error: 'Controleer productnummers, aantallen en bedragen.' });
      }
      const normalizedFees = fees.map(fee => ({ id: fee?.id, name: fee?.name, total: fee?.total }));
      if (normalizedFees.some(fee => !Number.isSafeInteger(fee.id) || fee.id < 0 || typeof fee.name !== 'string' || !fee.name.trim() || fee.name.length > 200 || typeof fee.total !== 'string' || !/^-?\d{1,8}(?:\.\d{1,2})?$/.test(fee.total))) {
        return res.status(400).json({ success: false, error: 'Controleer toeslagen en kortingen.' });
      }
      body = { version, reason: reason.trim(), actor: String(user.username || user.id) + ' (#' + user.id + ')', lines: normalized, fees: normalizedFees, points_redeemed };
      body.request_id = createHash('sha256').update(JSON.stringify([id, body])).digest('hex');
    }
    let params;
    if (req.method === 'GET' && req.query.product_id !== undefined) {
      const product_id = Number(req.query.product_id);
      const variation_id = Number(req.query.variation_id || 0);
      if (!Number.isSafeInteger(product_id) || product_id < 1 || !Number.isSafeInteger(variation_id) || variation_id < 0) return res.status(400).json({ success: false, error: 'Ongeldig product.' });
      params = { product_id, variation_id };
    }
    const result = await correctBdmposOrder(id, body, params);
    if (req.method === 'POST') {
      const refreshed = await invalidateOrderPages();
      return res.status(200).json({ ...result, overview_refresh_failed: !refreshed });
    }
    return res.status(200).json(result);
  } catch (error) {
    const status = Number(error.response?.status);
    const message = error.response?.data?.message || error.message || 'Bestelling corrigeren mislukt.';
    return res.status([400, 404, 409].includes(status) ? status : 503).json({ success: false, error: message });
  }
}
