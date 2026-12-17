import WooCommerceRestApi from "@woocommerce/woocommerce-rest-api";
import { getWooHttpsAgent } from "../../../lib/woocommerce-transport";
import { extractCustomerPoints, getCustomersPoints } from "../../../lib/customerPoints";
import { requireSession } from '../../../lib/session';
import { fetchBdmposCustomers } from '../../../lib/bdmpos-core';

const WooCommerce = WooCommerceRestApi.default || WooCommerceRestApi;

const api = new WooCommerce({
  url: process.env.WOO_SITE_URL || process.env.WOOCOMMERCE_URL || "https://www.bendemen.com",
  consumerKey: process.env.WOO_CONSUMER_KEY || process.env.WOOCOMMERCE_CONSUMER_KEY || process.env.WOOCOMMERCE_KEY,
  consumerSecret: process.env.WOO_CONSUMER_SECRET || process.env.WOOCOMMERCE_CONSUMER_SECRET || process.env.WOOCOMMERCE_SECRET,
  version: "wc/v3",
  axiosConfig: { timeout: 30000, httpsAgent: getWooHttpsAgent() },
});

// A complete customer directory may span many WordPress worker cycles.
 // Share one refresh among cashiers and keep the last valid result in memory.
let customerSnapshot, customerRefresh, customerRetryAt = 0;
const CUSTOMER_TTL = 120000;
async function getCoreCustomers() {
  const now = Date.now();
  if (customerSnapshot && now-customerSnapshot.at<CUSTOMER_TTL) return {...customerSnapshot.data,stale:false};
  if (!customerRefresh && now>=customerRetryAt) {
    customerRefresh = fetchBdmposCustomers()
      .then(data => {
        if (!Array.isArray(data.customers)) throw new Error('Invalid customer directory');
        customerSnapshot = {data,at:Date.now()};
        return data;
      })
      .catch(error => {
        customerRetryAt=Date.now()+15000;
        console.warn('[CUSTOMER CACHE]',error.message);
        return null;
      })
      .finally(()=>{customerRefresh=null;});
  }
  if (customerSnapshot) return {...customerSnapshot.data,stale:true};
  if (!customerRefresh) return null;
  let timer;
  try {
    return await Promise.race([customerRefresh,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),7000);})]);
  } finally {clearTimeout(timer);}
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(405).json({ success: false, error: `Method ${req.method} not allowed` });
  }

  const session = await requireSession(req, res);
  if (!session) return;

  try {
    if (process.env.BDMPOS_CORE_URL && process.env.BDMPOS_CORE_SECRET) {
      const result = await getCoreCustomers();
      if (!result) {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Retry-After', '15');
        return res.status(202).json({success:false,loading:true,error:'Klanten worden op de achtergrond gesynchroniseerd.'});
      }
      res.setHeader('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
      return res.status(200).json({
        success: true,
        customers: result.customers,
        total: result.total,
        stale: Boolean(result.stale),
        source: 'bdmpos-core'
      });
    }

    const allCustomers = [];
    const perPage = 100;
    let page = 1;

    while (page <= 1000) {
      const response = await api.get("customers", { per_page: perPage, page });
      const customers = Array.isArray(response.data) ? response.data : [];

      let authoritativeBalances = {};
      try {
        authoritativeBalances = await getCustomersPoints(customers.map((customer) => customer.id));
      } catch (pointsError) {
        // Keep the customer list usable if the optional bridge is temporarily unavailable.
        console.error("WooCommerce Customer Points Fetch Error:", pointsError.message);
      }

      allCustomers.push(
        ...customers.map((customer) => {
          const fallbackPoints = extractCustomerPoints(customer);
          const authoritative = authoritativeBalances[String(customer.id)];
          return {
            ...customer,
            // Points & Rewards is the source of truth. Only fall back to customer
            // metadata when the bridge is unavailable for this customer.
            points_balance: Number.isFinite(Number(authoritative))
              ? Math.max(0, Number(authoritative))
              : fallbackPoints,
          };
        })
      );

      const totalPages = Number(
        response.headers?.['x-wp-totalpages'] ||
        response.headers?.['X-WP-TotalPages'] ||
        0
      );

      if (customers.length < perPage || (totalPages > 0 && page >= totalPages)) break;
      page += 1;
    }

    res.setHeader('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
    return res.status(200).json({
      success: true,
      customers: allCustomers,
      total: allCustomers.length,
    });
  } catch (error) {
    console.error("WooCommerce Customers Fetch Error:", error.response?.data || error.message);
    return res.status(502).json({ success: false, error: error.response?.data?.message || error.message || 'Fout bij ophalen klanten' });
  }
}
