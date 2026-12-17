import WooCommerceRestApi from '@woocommerce/woocommerce-rest-api';
import axios from 'axios';
import { getWooHttpsAgent } from '../../../lib/woocommerce-transport';
import { requireSession } from '../../../lib/session';
import db from '../../../lib/db';
import { getStoreCatalogExclusions, isCatalogProductVisible } from '../../../lib/catalog-exclusions';
import { fetchBdmposCatalog } from '../../../lib/bdmpos-core';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SERVER_CACHE_TTL = 5 * 60 * 1000;

// VPS-side warm cache. Next/PM2 processes keep this in memory so the POS
// does not have to wait for WooCommerce on every request.
const getCache = (storeId) => {
  if (!globalThis.__bdmPosProductsCaches) globalThis.__bdmPosProductsCaches = new Map();
  const key = String(storeId || 'global');
  if (!globalThis.__bdmPosProductsCaches.has(key)) {
    globalThis.__bdmPosProductsCaches.set(key, { data: null, updatedAt: 0, loading: null });
  }
  return globalThis.__bdmPosProductsCaches.get(key);
};

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(405).json({ success: false, error: `Method ${req.method} Not Allowed` });
  }

  const session = await requireSession(req, res);
  if (!session) return;

  const role = String(session.role || '').toLowerCase();
  const isAdmin = ['admin', 'super_admin', 'administrator'].includes(role);
  const assignedStoreIds = String(session.store_id || '').split(',').map(id => id.trim()).filter(Boolean);
  const requestedQueryStoreId = req.query?.store_id ? String(req.query.store_id) : null;
  if (requestedQueryStoreId && !isAdmin && !assignedStoreIds.includes(requestedQueryStoreId)) {
    return res.status(403).json({ success: false, error: 'Geen toegang tot dit filiaal.' });
  }
  const requestedStoreId = requestedQueryStoreId || (isAdmin ? null : (assignedStoreIds[0] || null));
  if (!isAdmin && !requestedStoreId) {
    return res.status(403).json({ success: false, error: 'Er is geen filiaal aan dit account gekoppeld.' });
  }
  if (isAdmin && req.query?.store_id) {
    const [storeRows] = await db.query('SELECT id FROM stores WHERE id = ? LIMIT 1', [requestedStoreId]);
    if (!storeRows[0]) return res.status(400).json({ success: false, error: 'Ongeldig filiaal voor catalogusfilter.' });
  }
  const includeExcluded = req.query?.include_excluded === '1' && isAdmin;
  const formatResponse = (data) => {
    if (!includeExcluded) {
      const { allProducts, ...publicData } = data;
      return publicData;
    }
    const allProducts = Array.isArray(data.allProducts) ? data.allProducts : data.products;
    // Keep the normal POS-visible list in "products". Admin-only callers also
    // receive the unfiltered source list separately for managing exclusions.
    return { ...data, products: data.products, allProducts, count: data.products.length };
  };

  const cache = getCache(requestedStoreId);
  const forceRefresh = req.query?.refresh === '1' || req.query?.fresh === '1';
  const coreEnabled = Boolean(process.env.BDMPOS_CORE_URL && process.env.BDMPOS_CORE_SECRET);
  const cacheAge = Date.now() - cache.updatedAt;

  // Normal POS requests get the warmed VPS cache immediately. Explicit
  // refresh/preload requests rebuild it from WooCommerce.
  if (!coreEnabled && !forceRefresh && cache.data && cacheAge < SERVER_CACHE_TTL) {
    res.setHeader('Cache-Control', 'private, max-age=0, stale-while-revalidate=300');
    res.setHeader('X-POS-Product-Cache', 'HIT');
    return res.status(200).json(formatResponse(cache.data));
  }

  // Prevent 10 POS terminals from all rebuilding the same WooCommerce cache.
  if (cache.loading) {
    try {
      const data = await cache.loading;
      res.setHeader('Cache-Control', 'private, max-age=0, stale-while-revalidate=300');
      res.setHeader('X-POS-Product-Cache', 'WAIT');
      return res.status(200).json(formatResponse(data));
    } catch (_) {
      // Continue and try a fresh request below.
    }
  }

  cache.loading = (async () => {
    const url = process.env.WOOCOMMERCE_URL || process.env.NEXT_PUBLIC_WOOCOMMERCE_URL || 'https://www.bendemen.com';

    // Opt-in migration: when both server-only Core settings exist, use the
    // authenticated bridge. Otherwise retain the legacy WooCommerce API path.
    if (process.env.BDMPOS_CORE_URL && process.env.BDMPOS_CORE_SECRET) {
      const coreCatalog = await fetchBdmposCatalog({ fresh: forceRefresh });
      const normalizedProducts = coreCatalog.products.map(product => ({
        ...product,
        id: Number(product.id),
        menu_order: product.menu_order ?? 0,
        primary_category_id: Number(product.primary_category_id || product.categories?.[0]?.id || 0),
        categories: Array.isArray(product.categories) ? product.categories : [],
        images: Array.isArray(product.images) ? product.images : [],
        attributes: Array.isArray(product.attributes) ? product.attributes : [],
        variations: Array.isArray(product.variations) ? product.variations : [],
        variations_data: Array.isArray(product.variations_data) ? product.variations_data : []
      }));
      const exclusions = await getStoreCatalogExclusions(requestedStoreId);
      const visibleProducts = normalizedProducts.filter(product =>
        isCatalogProductVisible(product, exclusions, coreCatalog.categories)
      );
      return {
        success: true,
        count: visibleProducts.length,
        products: visibleProducts,
        allProducts: normalizedProducts,
        catalogCategories: coreCatalog.categories,
        categoryRules: exclusions.categoryRules || {},
        store_id: requestedStoreId,
        cached_at: new Date(coreCatalog.updatedAt || Date.now()).toISOString(),
        source: 'bdmpos-core',
        stale: Boolean(coreCatalog.stale)
      };
    }

    const consumerKey = process.env.WOOCOMMERCE_CONSUMER_KEY || process.env.WOO_CONSUMER_KEY || process.env.WOOCOMMERCE_KEY || process.env.NEXT_PUBLIC_WOOCOMMERCE_KEY;
    const consumerSecret = process.env.WOOCOMMERCE_CONSUMER_SECRET || process.env.WOO_CONSUMER_SECRET || process.env.WOOCOMMERCE_SECRET || process.env.NEXT_PUBLIC_WOOCOMMERCE_SECRET;

    if (!consumerKey || !consumerSecret) throw new Error('WooCommerce API sleutels zijn niet geconfigureerd in .env');

    const authHeader = 'Basic ' + Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64');
    const customHeaders = {
      Authorization: authHeader,
      'Content-Type': 'application/json',
      'User-Agent': 'BDM-POS-Client/1.0',
      'Cache-Control': 'no-cache'
    };

    // Bind only WooCommerce HTTPS traffic to the VPS IP that can reach
    // bendemen.com. Leave the server-wide default route and Mailcow untouched.
    const wooHttpsAgent = getWooHttpsAgent();

    const fetchJson = async (endpoint, options = {}, timeoutMs = 20000) => {
      const response = await axios.get(endpoint, {
        headers: { ...customHeaders, ...(options.headers || {}) },
        timeout: timeoutMs,
        httpsAgent: wooHttpsAgent,
        ...(options.params ? { params: options.params } : {})
      });
      return response.data;
    };

    const batchSize = 100;
    const maxPages = 1000;
    const products = [];

    // Fetch each allowed status separately: WooCommerce versions and plugins
    // do not consistently support comma-separated status filters.
    for (const productStatus of ['publish', 'private']) {
      for (let page = 1; page <= maxPages; page += 1) {
        const endpoint = `${url}/wp-json/wc/v3/products?per_page=${batchSize}&page=${page}&status=${productStatus}&orderby=menu_order&order=asc`;
        let rawProducts;
        try {
          rawProducts = await fetchJson(endpoint, {}, 20000);
        } catch (fetchErr) {
          console.warn(`[PRODUCTS API]: ${productStatus} batch ${page} via fetch mislukt: ${fetchErr.message}. Probeert SDK fallback...`);
          try {
            const api = new WooCommerceRestApi({ url, consumerKey, consumerSecret, version: 'wc/v3', axiosConfig: { timeout: 25000, headers: customHeaders, httpsAgent: wooHttpsAgent } });
            const response = await api.get('products', { per_page: batchSize, page, status: productStatus, orderby: 'menu_order', order: 'asc' });
            rawProducts = response.data || [];
          } catch (sdkErr) {
            console.error(`[PRODUCTS API]: ${productStatus} batch ${page} definitief mislukt:`, sdkErr.message);
            throw sdkErr;
          }
        }
        if (!Array.isArray(rawProducts) || rawProducts.length === 0) break;
        products.push(...rawProducts);
        console.log(`[PRODUCTS API]: ${productStatus} batch ${page} geladen (${rawProducts.length}), totaal ${products.length}`);
        if (rawProducts.length < batchSize) break;
        await sleep(50);
      }
    }
    const uniqueProducts = [...new Map(products.map(product => [Number(product.id), product])).values()];
    products.length = 0;
    products.push(...uniqueProducts);

    products.sort((a, b) => {
      const orderA = Number.isFinite(Number(a.menu_order)) ? Number(a.menu_order) : 0;
      const orderB = Number.isFinite(Number(b.menu_order)) ? Number(b.menu_order) : 0;
      return orderA - orderB || Number(a.id || 0) - Number(b.id || 0);
    });

    const variableProducts = products.filter(
      (product) => product.type === 'variable' && Array.isArray(product.variations) && product.variations.length > 0
    );
    const variationMap = new Map();
    const variationBatchSize = 5;

    for (let start = 0; start < variableProducts.length; start += variationBatchSize) {
      const batch = variableProducts.slice(start, start + variationBatchSize);
      await Promise.all(batch.map(async (product) => {
        try {
          const allVariations = [];
          for (let page = 1; page <= maxPages; page += 1) {
            const variations = await fetchJson(
              `${url}/wp-json/wc/v3/products/${product.id}/variations?per_page=${batchSize}&page=${page}&orderby=menu_order&order=asc`,
              {},
              40000
            );
            if (!Array.isArray(variations) || variations.length === 0) break;
            allVariations.push(...variations);
            if (variations.length < batchSize) break;
          }
          allVariations.sort((a, b) => {
            const orderA = Number.isFinite(Number(a.menu_order)) ? Number(a.menu_order) : 0;
            const orderB = Number.isFinite(Number(b.menu_order)) ? Number(b.menu_order) : 0;
            return orderA - orderB || Number(a.id || 0) - Number(b.id || 0);
          });
          variationMap.set(product.id, allVariations);
        } catch (err) {
          console.error(`[VARIATION SKIPPED] Fout bij ophalen variaties voor product #${product.id}:`, err.message);
          variationMap.set(product.id, []);
        }
      }));
      console.log(`[PRODUCTS API]: variatiebatch verwerkt (${Math.min(start + variationBatchSize, variableProducts.length)}/${variableProducts.length})`);
    }

    let catalogCategories = [];
    try {
      for (let page = 1; page <= maxPages; page += 1) {
        const pageCategories = await fetchJson(`${url}/wp-json/wc/v3/products/categories?per_page=${batchSize}&page=${page}&hide_empty=false&orderby=id&order=asc`, {}, 20000);
        if (!Array.isArray(pageCategories) || pageCategories.length === 0) break;
        catalogCategories.push(...pageCategories.map(category => ({ id: Number(category.id), name: category.name, slug: category.slug || '', parent: Number(category.parent || 0) })));
        if (pageCategories.length < batchSize) break;
      }
      catalogCategories = [...new Map(catalogCategories.map(category => [category.id, category])).values()];
    } catch (categoryError) {
      console.error('[PRODUCTS API] Categorieboom ophalen mislukt:', categoryError.message);
      catalogCategories = [...new Map(products.flatMap(product => product.categories || []).map(category => [Number(category.id), { id: Number(category.id), name: category.name, slug: category.slug || '', parent: 0 }])).values()];
    }

    const normalizedProducts = products.map((product) => {
      const rawVariations = variationMap.get(product.id) || [];
      const variationsData = rawVariations.map((v) => ({
        id: v.id,
        variation_id: v.id,
        menu_order: v.menu_order ?? 0,
        price: v.price || v.regular_price || 0,
        regular_price: v.regular_price || 0,
        sale_price: v.sale_price || null,
        stock_quantity: v.stock_quantity,
        in_stock: v.in_stock ?? v.stock_status === 'instock',
        attributes: Array.isArray(v.attributes)
          ? v.attributes.map((attr) => ({ id: attr.id, name: attr.name, option: attr.option }))
          : []
      }));

      return {
        id: product.id,
        name: product.name,
        status: product.status || 'publish',
        slug: product.slug,
        menu_order: product.menu_order ?? 0,
        price: product.price || product.regular_price || 0,
        regular_price: product.regular_price || 0,
        sale_price: product.sale_price || null,
        stock_quantity: product.stock_quantity,
        in_stock: product.in_stock ?? product.stock_status === 'instock',
        type: product.type,
        categories: Array.isArray(product.categories)
          ? product.categories.map((c) => ({ id: c.id, name: c.name, slug: c.slug }))
          : [],
        primary_category_id: Number((product.meta_data || []).find(meta => ['_yoast_wpseo_primary_product_cat', 'rank_math_primary_product_cat', '_rank_math_primary_product_cat'].includes(meta.key))?.value || product.primary_category_id || product.categories?.[0]?.id || 0),
        images: Array.isArray(product.images)
          ? product.images.map((img) => ({ id: img.id, src: img.src, alt: img.alt }))
          : [],
        attributes: Array.isArray(product.attributes) ? product.attributes : [],
        variations: Array.isArray(product.variations) ? product.variations : [],
        variations_data: variationsData
      };
    });

    // Apply centrally stored admin exclusions to the POS catalog only.
    // WooCommerce products and categories remain untouched on the webshop.
    const exclusions = await getStoreCatalogExclusions(requestedStoreId);
    const visibleProducts = normalizedProducts.filter(product =>
      isCatalogProductVisible(product, exclusions, catalogCategories)
    );

    return {
      success: true,
      count: visibleProducts.length,
      products: visibleProducts,
      allProducts: normalizedProducts,
      catalogCategories,
      categoryRules: exclusions.categoryRules || {},
      store_id: requestedStoreId,
      cached_at: new Date().toISOString()
    };
  })();

  try {
    const data = await cache.loading;
    cache.data = data;
    cache.updatedAt = data.stale ? 0 : Date.now();
    res.setHeader('Cache-Control', 'private, max-age=0, stale-while-revalidate=300');
    res.setHeader('X-POS-Product-Cache', 'MISS');
    return res.status(200).json(formatResponse(data));
  } catch (error) {
    // Manual syncs must never report success when only stale VPS cache is available.
    if (cache.data && !forceRefresh && !coreEnabled) {
      res.setHeader('X-POS-Product-Cache', 'STALE');
      return res.status(200).json({ ...formatResponse(cache.data), stale: true });
    }
    console.error('Fout bij ophalen WooCommerce producten:', error);
    return res.status(503).json({ success: false, stale: Boolean(cache.data), error: error.message || 'Fout bij ophalen producten' });
  } finally {
    cache.loading = null;
  }
}