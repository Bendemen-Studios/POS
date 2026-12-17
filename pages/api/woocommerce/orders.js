import { indexedOrderPage } from '../../../lib/order-index';
import { cachedOrderPage, invalidateOrderPages } from '../../../lib/order-page-cache';
import WooCommerceRestApi from '@woocommerce/woocommerce-rest-api';
import axios from 'axios';
import { getWooHttpsAgent } from '../../../lib/woocommerce-transport';
import { requireSession } from '../../../lib/session';
import { getPosPurchaseReference, isPosPurchase } from '../../../lib/pos-purchase-reference.mjs';

const withPurchaseReference = order => ({ ...order, is_pos_purchase: isPosPurchase(order), pos_purchase_reference: getPosPurchaseReference(order) });
import { fetchBdmposOrders, completeBdmposOrder, callBdmposWooApi } from '../../../lib/bdmpos-core';

export default async function handler(req, res) {
  const { method } = req;
  res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');

  const session = await requireSession(req, res, { roles: ['admin', 'super_admin', 'administrator'] });
  if (!session) return;

  // Order reads and writes use Core when configured. The existing POS route
  // remains the single application workflow; Core only forwards the WooCommerce operation.
  if (method === 'GET' && process.env.BDMPOS_CORE_URL && process.env.BDMPOS_CORE_SECRET) {
    try {
      const query = {
        page: String(Math.max(1, Math.min(1000000, Math.trunc(Number(req.query?.page) || 1)))),
        perPage: req.query?.per_page || 50,
        after: req.query?.after,
        before: req.query?.before,
        status: req.query?.status,
        source: req.query?.source
      };
      if (process.env.BDMPOS_ORDER_INDEX_ENABLED === '1' && req.query.overview === '1' && req.query.live !== '1' && req.query.fresh !== '1' && !query.after && !query.before && !query.status) return res.status(200).json(await indexedOrderPage(query));
      const load = async (pageQuery = query, cacheRevision) => {
      const data = await fetchBdmposOrders({ ...pageQuery, cacheRevision });
      if (['pos', 'online'].includes(pageQuery.source) && data.source_filter !== pageQuery.source) throw new Error('Update BDM POS Core voor de nieuwe bestelfilters.');
      return {
        success: true,
        count: data.orders.length,
        total: data.has_more ? null : Number(data.total ?? data.orders.length),
        has_more: Boolean(data.has_more),
        total_pages: Number(data.total_pages || 1),
        orders: data.orders.map(withPurchaseReference),
        source: 'bdmpos-core',
        read_only: true
      };
      };
      return res.status(200).json(req.query.overview === '1' ? await cachedOrderPage(query, load, { fresh: req.query.fresh === '1' }) : await load());
    } catch (error) {
      console.error('[ORDERS API]: BDM POS Core read failed:', error.message);
      return res.status(503).json({
        success: false,
        error: error.message || 'Fout bij synchroniseren van bestellingen via BDM POS Core',
        orders: [],
        source: 'bdmpos-core'
      });
    }
  }

  // Fallbacks voor verschillende .env-variabelennamen
  const url = process.env.WOOCOMMERCE_URL || process.env.NEXT_PUBLIC_WOOCOMMERCE_URL || 'https://www.bendemen.com';
  const consumerKey = process.env.WOOCOMMERCE_CONSUMER_KEY || process.env.WOO_CONSUMER_KEY || process.env.WOOCOMMERCE_KEY || process.env.NEXT_PUBLIC_WOOCOMMERCE_KEY;
  const consumerSecret = process.env.WOOCOMMERCE_CONSUMER_SECRET || process.env.WOO_CONSUMER_SECRET || process.env.WOOCOMMERCE_SECRET || process.env.NEXT_PUBLIC_WOOCOMMERCE_SECRET;

  if (!consumerKey || !consumerSecret) {
    return res.status(500).json({
      success: false,
      error: 'WooCommerce API sleutels ontbreken in .env'
    });
  }

  const authHeader = 'Basic ' + Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64');
  const httpsAgent = getWooHttpsAgent();

  if (method === 'GET' && ['pos', 'online'].includes(req.query?.source)) return res.status(503).json({ success: false, error: 'Bestelfilters vereisen BDM POS Core.' });

  // GET: Bestellingen ophalen
  if (method === 'GET') {
    try {
      let orders = [];
      let total = 0;
      let totalPages = 1;
      const page = Math.max(1, Math.min(1000000, Math.trunc(Number(req.query?.page) || 1)));
      const perPage = Math.max(1, Math.min(100, Math.trunc(Number(req.query?.per_page) || 50)));
      const params = { page, per_page: perPage, order: 'desc', orderby: 'date' };

      try {
        const api = new WooCommerceRestApi({
          url,
          consumerKey,
          consumerSecret,
          version: 'wc/v3',
          axiosConfig: {
            timeout: 30000,
            httpsAgent,
            headers: {
              'Content-Type': 'application/json',
              'Connection': 'close'
            }
          }
        });

        const { data, headers } = await api.get('orders', params);
        orders = data;
        total = Number(headers?.['x-wp-total'] ?? orders.length);
        totalPages = Math.max(1, Number(headers?.['x-wp-totalpages']) || 1);
      } catch (sdkErr) {
        console.warn('[ORDERS API]: SDK GET mislukt/timeout, schakelt over naar native fetch fallback...', sdkErr.message);

        const fallbackResponse = await axios.get(`${url}/wp-json/wc/v3/orders`, { params, timeout: 30000, httpsAgent, headers: { Authorization: authHeader, 'Content-Type': 'application/json' } });
        orders = fallbackResponse.data;
        total = Number(fallbackResponse.headers?.['x-wp-total'] ?? orders.length);
        totalPages = Math.max(1, Number(fallbackResponse.headers?.['x-wp-totalpages']) || 1);
      }

      return res.status(200).json({
        success: true,
        count: Array.isArray(orders) ? orders.length : 0,
        total,
        total_pages: totalPages,
        orders: Array.isArray(orders) ? orders.map(withPurchaseReference) : []
      });

    } catch (error) {
      console.error('Fout bij ophalen WooCommerce bestellingen:', error.message);
      return res.status(500).json({
        success: false,
        error: error.message || 'Fout bij ophalen bestellingen',
        orders: []
      });
    }
  }

  // PUT: Orderstatus bijwerken
  if (method === 'PUT') {
    const { id, status } = req.body;
    if (!id || !status) {
      return res.status(400).json({ success: false, error: 'Order ID en status zijn verplicht.' });
    }
    if (process.env.BDMPOS_CORE_URL && process.env.BDMPOS_CORE_SECRET && String(status || '').toLowerCase() !== 'completed') {
      try {
        const result = await callBdmposWooApi({ method: 'PUT', path: `/orders/${encodeURIComponent(String(id))}`, data: { status } });
        await invalidateOrderPages();
        return res.status(200).json({ success: true, order: result.data, source: 'bdmpos-core' });
      } catch (error) {
        console.error('[ORDERS API]: BDM POS Core update failed:', error.message);
        return res.status(503).json({ success: false, error: error.message || 'Bestelling bijwerken via BDM POS Core mislukt.' });
      }
    }
    if (String(status || '').toLowerCase() === 'completed' && process.env.BDMPOS_CORE_URL && process.env.BDMPOS_CORE_SECRET) {
      try {
        const result = await completeBdmposOrder(id, 'Order afgerond via Bendemen POS.');
        await invalidateOrderPages();
        return res.status(200).json({ success: true, order: result.order, source: 'bdmpos-core', already_completed: result.already_completed });
      } catch (error) {
        console.error('[ORDERS API]: BDM POS Core completion failed:', error.message);
        return res.status(503).json({ success: false, error: error.message || 'Bestelling afronden via BDM POS Core mislukt.' });
      }
    }
    try {
      let updatedOrder;

      try {
        const api = new WooCommerceRestApi({
          url,
          consumerKey,
          consumerSecret,
          version: 'wc/v3',
          axiosConfig: {
            timeout: 15000,
            headers: {
              'Content-Type': 'application/json',
              'Connection': 'close'
            }
          }
        });

        const { data } = await api.put(`orders/${id}`, { status });
        updatedOrder = data;
      } catch (sdkErr) {
        console.warn(`[ORDERS API]: SDK PUT mislukt voor order #${id}, schakelt over naar native fetch fallback...`, sdkErr.message);

        const fallbackResponse = await axios.put(`${url}/wp-json/wc/v3/orders/${id}`, { status }, { timeout: 30000, httpsAgent, headers: { Authorization: authHeader, 'Content-Type': 'application/json' } });
        updatedOrder = fallbackResponse.data;
      }

      return res.status(200).json({ success: true, order: updatedOrder });

    } catch (error) {
      console.error(`Fout bij bijwerken orderstatus #${id}:`, error.message);
      return res.status(500).json({
        success: false,
        error: error.message || 'Fout bij bijwerken orderstatus'
      });
    }
  }

  res.setHeader('Allow', ['GET', 'PUT']);
  return res.status(405).end(`Method ${method} Not Allowed`);
}