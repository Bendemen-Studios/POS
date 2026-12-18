import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import PosNotice, { PosToast } from '../components/PosNotice';
import PaidSaleAlert from '../components/PaidSaleAlert';
import { canManagePaidSales, reviewSales, isSaleReviewBlocked } from '../lib/pos-notice.mjs';
import { useRouter } from 'next/router';
import Link from 'next/link';
import ConnectionStatus, { usePosConnection } from '../components/ConnectionStatus';
import { checkPosConnection, getPosConnectionSnapshot } from '../lib/pos-connection.mjs';

import { readSaleQueue, readSaleJournal, saleKey, saleFingerprint, beginSaleJournal, confirmAndQueueSale, discardUnpaidJournal, prepareQueuedSales, settleQueuedSale, saleForRegistration, localRegistrationFailure } from '../lib/pos-sale-queue.mjs';

export default function POSHome({ globalNoticeOpen = false } = {}) {
  const router = useRouter();
  const effectCallbacks = useRef({});
  const [currentUser, setCurrentUser] = useState(null);
  const [selectedStore, setSelectedStore] = useState(() => { if (typeof window === 'undefined') return null; try { return JSON.parse(localStorage.getItem('selectedStore') || localStorage.getItem('pos_selected_store') || 'null'); } catch (_) { return null; } });
  const [allStores, setAllStores] = useState([]);
  const [activeTab, setActiveTab] = useState(() => { if (typeof window !== 'undefined') return localStorage.getItem('pos_active_tab') || 'pos'; return 'pos'; });
  const [isChecking, setIsChecking] = useState(true);
  const [products, setProducts] = useState(() => { if (typeof window !== 'undefined') { try { const savedStore = JSON.parse(localStorage.getItem('selectedStore') || localStorage.getItem('pos_selected_store') || 'null'); const storeId = savedStore?.id || savedStore?.store_id; if (!storeId) return []; const saved = localStorage.getItem('pos_cached_products_' + storeId); return saved ? JSON.parse(saved) : []; } catch (_) { return []; } } return []; });
  const [catalogCategoryRules, setCatalogCategoryRules] = useState(() => { if (typeof window !== 'undefined') { try { const store = JSON.parse(localStorage.getItem('selectedStore') || localStorage.getItem('pos_selected_store') || 'null'); return JSON.parse(localStorage.getItem('pos_category_rules_' + (store?.id || store?.store_id || 'default')) || '{}'); } catch (_) {} } return {}; });
  const [catalogCategories, setCatalogCategories] = useState(() => { if (typeof window !== 'undefined') { try { const store = JSON.parse(localStorage.getItem('selectedStore') || localStorage.getItem('pos_selected_store') || 'null'); return JSON.parse(localStorage.getItem('pos_catalog_categories_' + (store?.id || store?.store_id || 'default')) || '[]'); } catch (_) {} } return []; });
  const [cart, setCart] = useState(() => { if (typeof window !== 'undefined') { try { const saved = localStorage.getItem('pos_cart'); return saved ? JSON.parse(saved) : []; } catch (_) { return []; } } return []; });
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('ALL');
  const [selectedProductForVariations, setSelectedProductForVariations] = useState(null);
  const [openAmountProduct, setOpenAmountProduct] = useState(null);
  const [customPriceInput, setCustomPriceInput] = useState('');
  const [showCustomModal, setShowCustomModal] = useState(false);
  const [customItem, setCustomItem] = useState({ name: '', price: '' });
  const [showStoreModal, setShowStoreModal] = useState(false);
  const [completedOrderForReceipt, setCompletedOrderForReceipt] = useState(null);
  const [receiptPrinting, setReceiptPrinting] = useState(false);
  const [stockWarningModal, setStockWarningModal] = useState({ show: false, product: null, variation: null, price: 0, cartItemId: null, quantityDelta: 1 });
  const [customers, setCustomers] = useState(() => { if (typeof window !== 'undefined') { try { const saved = localStorage.getItem('pos_cached_customers'); return saved ? JSON.parse(saved) : []; } catch (_) { return []; } } return []; });
  const [selectedCustomer, setSelectedCustomer] = useState(() => { if (typeof window !== 'undefined') { try { const saved = localStorage.getItem('pos_selected_customer'); return saved ? JSON.parse(saved) : null; } catch (_) { return null; } } return null; });
  const [customerSearch, setCustomerSearch] = useState('');
  const [pointsToRedeem, setPointsToRedeem] = useState(0);
  const [redeemedDiscount, setRedeemedDiscount] = useState(0);
  const [discountType, setDiscountType] = useState('none');
  const [discountValue, setDiscountValue] = useState(0);
  const [loading, setLoading] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [checkoutStatus, setCheckoutStatus] = useState(null);
  const [pendingOfflineCount, setPendingOfflineCount] = useState(0);
  const [reviewOrders, setReviewOrders] = useState(null);
  const pendingSyncCount = Math.max(0, pendingOfflineCount - (reviewOrders?.length || 0));
  const dismissNotice = useCallback(() => setCheckoutStatus(null), []);
  const notify = (type, message) => setCheckoutStatus({ type, message });
  const paidJournalRef = useRef(null);
  const { online: serverOnline } = usePosConnection();
  const checkoutInFlight = useRef(false);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState('sumup');
  const [paymentMethodByStore, setPaymentMethodByStore] = useState(() => { if (typeof window === 'undefined') return {}; try { return JSON.parse(localStorage.getItem('pos_payment_method_by_store') || '{}'); } catch (_) { return {}; } });
  const [cashGiven, setCashGiven] = useState('');
  const [showManualPinConfirm, setShowManualPinConfirm] = useState(false);
  const [pickupOrders, setPickupOrders] = useState([]);
  const [pickupCheckout, setPickupCheckout] = useState(null);
  const [pickupPaymentsInFlight, setPickupPaymentsInFlight] = useState(0);
  const [loadingPickup, setLoadingPickup] = useState(false);
  const offlineSyncInFlight = useRef(null);
  const backgroundSyncState = useRef({ running: false, lastRun: 0 });

  useEffect(() => { if (typeof window !== 'undefined' && customers.length > 0) localStorage.setItem('pos_cached_customers', JSON.stringify(customers)); }, [customers]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('pos_cart', JSON.stringify(cart)); }, [cart]);
  useEffect(() => { if (typeof window !== 'undefined') { if (selectedCustomer) localStorage.setItem('pos_selected_customer', JSON.stringify(selectedCustomer)); else localStorage.removeItem('pos_selected_customer'); } }, [selectedCustomer]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('pos_active_tab', activeTab); }, [activeTab]);
  useEffect(() => {
    if (!selectedStore) return;
    const storeId = String(selectedStore.id || selectedStore.store_id || 1);
    const methods = selectedStore.payment_methods || { sumup: true, manual_pin: true, cash: true };
    const saved = paymentMethodByStore[storeId];
    const allowed = method => (method === 'sumup' && methods.sumup !== false) || (method === 'manual_pin' && methods.manual_pin !== false) || (method === 'cash' && methods.cash !== false);
    const fallback = methods.sumup !== false ? 'sumup' : methods.manual_pin !== false ? 'manual_pin' : 'cash';
    if (saved && allowed(saved)) setSelectedPaymentMethod(saved); else setSelectedPaymentMethod(fallback);
  }, [selectedStore, paymentMethodByStore]);
  const selectPaymentMethod = method => { setSelectedPaymentMethod(method); if (!selectedStore || typeof window === 'undefined') return; const storeId = String(selectedStore.id || selectedStore.store_id || 1); setPaymentMethodByStore(prev => { const next = { ...prev, [storeId]: method }; localStorage.setItem('pos_payment_method_by_store', JSON.stringify(next)); return next; }); };
  const formatAttributes = attributes => { if (!attributes || !Array.isArray(attributes) || attributes.length === 0) return ''; return attributes.map(a => `${a.name || a.slug || 'Optie'}: ${a.option || 'Standaard'}`).join(' | '); };
  const readLocalArray = (key, fallback = []) => { try { const raw = localStorage.getItem(key); if (!raw) return fallback; const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed : fallback; } catch (_) { return fallback; } };
  const updateQueueCount = queue => { setPendingOfflineCount(queue.length); setReviewOrders(reviewSales(queue)); };
  const checkServerConnection = checkPosConnection;
  const fetchWithServerCheck = async (url, options = {}, timeout = 10000) => { const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeout); try { return await fetch(url, { ...options, cache: 'no-store', signal: controller.signal, headers: { ...(options.headers || {}), 'Cache-Control': 'no-cache, no-store, must-revalidate' } }); } finally { clearTimeout(timer); } };
  const parsePaymentMethods = pm => { let methods = { sumup: true, manual_pin: true, cash: true }; if (!pm) return methods; if (typeof pm === 'string') { try { methods = JSON.parse(pm); } catch (_) {} } else if (typeof pm === 'object') methods = { ...methods, ...pm }; return methods; };
  const handleSelectStore = (store, shouldCloseModal = true) => { if (!store) return; const parsedMethods = parsePaymentMethods(store.payment_methods); const storeData = { id: store.id || store.store_id || 1, store_id: store.id || store.store_id || 1, name: store.store_name || store.name || 'Ons Winkeltje', store_name: store.store_name || store.name || 'Ons Winkeltje', location: store.address || store.location || '', address: store.address || store.location || '', pickup_id: store.pickup_id || null, terminal_id: store.terminal_id || null, payment_methods: parsedMethods, cached_at: Date.now() }; setSelectedStore(storeData); localStorage.setItem('selectedStore', JSON.stringify(storeData)); localStorage.setItem('pos_selected_store', JSON.stringify(storeData)); if (shouldCloseModal) setShowStoreModal(false); };
  const loadOfflineCaches = () => { const cachedCustomers = readLocalArray('pos_cached_customers'); if (cachedCustomers.length) setCustomers(prev => prev.length ? prev : cachedCustomers); };
  useEffect(() => {
    try {
      const user = JSON.parse(localStorage.getItem('pos_user') || 'null');
      const token = localStorage.getItem('pos_token');
      if (!user || !user.id || !token) {
        window.location.replace('/login');
        return;
      }
      const store = JSON.parse(localStorage.getItem('selectedStore') || localStorage.getItem('pos_selected_store') || 'null');
      if (!store?.id && !store?.store_id) {
        window.location.replace('/select-store');
        return;
      }
      setCurrentUser(user);
      effectCallbacks.current.handleSelectStore?.(store, false);
      effectCallbacks.current.loadOfflineCaches?.();
      effectCallbacks.current.checkOfflineQueue?.();
      // Recover a paid sale if a previous page was closed between payment
      // confirmation and the final durable outbox write. Never auto-charge.
      effectCallbacks.current.recoverPaidSale?.();
    } catch (error) {
      console.warn('[POS] Ongeldige lokale sessie of filiaal:', error.message);
      window.location.replace('/login');
    } finally {
      setIsChecking(false);
    }
  }, []);
  const recoverPaidSale = async () => {
    try {
      const journal = readSaleJournal(localStorage);
      if (journal?.paymentState !== 'confirmed') return;
      const { queue, sameCart } = await confirmAndQueueSale(localStorage, navigator.locks, journal);
      updateQueueCount(queue);
      if (sameCart) { setCart([]); setSelectedCustomer(null); }
      setCheckoutStatus({ success: true, message: 'Eerder bevestigde betaling hersteld. Bestelling staat veilig in de wachtrij.' });
      window.dispatchEvent(new CustomEvent('pos:offline-order-added'));
    } catch (err) {
      setCheckoutStatus({ success: false, message: 'Betaalregistratie kon niet worden hersteld. Wis geen browsergegevens en betaal niet opnieuw. ' + err.message });
    }
  };

  const triggerOfflineSync = async (isManualClick = false) => {
    if (offlineSyncInFlight.current) return offlineSyncInFlight.current;

    const run = async () => {
      let successCount = 0, lastError = '';
      const confirmedItems = [];
      try {
        const savedQueue = await prepareQueuedSales(localStorage, navigator.locks);
        updateQueueCount(savedQueue);
        if (!savedQueue.length) {
          if (isManualClick) notify('success', 'Er staan geen bestellingen in de wachtrij.');
          return;
        }
        if (!await checkPosConnection()) return;

        for (const order of savedQueue) {
          if (navigator.onLine === false || !getPosConnectionSnapshot().online) break;
          if (!isManualClick && Number(order._posQueueNextAt||0)>Date.now()) continue;
          const id = saleKey(order);
          if (!readSaleQueue(localStorage).some(current => saleKey(current) === id)) continue;
          try {
            // The server first durably registers the paid sale and then
            // owns WooCommerce retry scheduling. This HTTP call never waits
            // for the remote checkout and cannot charge a customer.
            const res = await fetchWithServerCheck('/api/woocommerce/paid-sales', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(saleForRegistration(order))
            }, 10000);
            const data = await res.json().catch(() => ({}));
            const sale=data.sale;
            if (res.ok && data.success && sale?.clientOrderId===id) {
              if(sale.status==='archived') {
                // A manager removed this recovery entry, not a confirmed sale.
                updateQueueCount(await settleQueuedSale(localStorage,navigator.locks,id,{archived:true}));
              } else if(sale.status==='complete' && sale.wooOrderId) {
                updateQueueCount(await settleQueuedSale(localStorage,navigator.locks,id,{confirmed:true}));
                successCount++;
                confirmedItems.push(...(order.orderItems||[]));
              } else {
                lastError=sale.error||'Server verwerkt de bestelling.';
                const review=sale.status==='review'?(sale.error||'Technische controle vereist.'):undefined;
                updateQueueCount(await settleQueuedSale(localStorage,navigator.locks,id,{
                  registered:true,attempts:sale.attempts,state:sale.status,review,
                  nextAt:Date.now()+(sale.status==='review'?15000:5000)
                }));
              }
            } else {
              lastError=String(data.error||'HTTP '+res.status);
              updateQueueCount(await settleQueuedSale(localStorage,navigator.locks,id,localRegistrationFailure(order,lastError)));
            }
          } catch (err) {
            lastError=err.message||'Geen verbinding met de server';
            // Genuine internet loss does not consume the retry budget.
            if(navigator.onLine!==false&&getPosConnectionSnapshot().online) {
              updateQueueCount(await settleQueuedSale(localStorage,navigator.locks,id,localRegistrationFailure(order,lastError)));
            }
          }
        }

        const remaining = readSaleQueue(localStorage);
        updateQueueCount(remaining);
        if (successCount) {
          window.dispatchEvent(new CustomEvent('pos:ajax-refresh', { detail: { offlineOrdersSynced: successCount } }));
          fetchQuickStock(confirmedItems).catch(err => console.warn('[POST-PURCHASE STOCK]', err));
          Promise.allSettled([fetchCustomers(), fetchUsersAsCustomers(), fetchPickupOrders(), fetchStores()])
            .catch(err => console.warn('[POST-PURCHASE SYNC]', err));
        }
        // Review alerts are independent of checkout notices and the cart.
        // Never repeat a modal on each poll or overwrite a newer checkout result.
        if (remaining.length && isManualClick && !remaining.some(order => order._posQueueReview)) {
          notify('warning', 'Nog ' + remaining.length + ' bestelling(en) in de wachtrij. De gegevens blijven bewaard. ' + lastError);
        }
      } catch (err) {
        setCheckoutStatus({ success: false, message: 'Bestelwachtrij niet bereikbaar: ' + err.message + '. Wis geen browsergegevens.' });
      }
    };
    // This lock prevents two tabs from sending the same queue concurrently.
    // Storage updates use a separate, short lock so payment never waits for it.
    const locks = navigator.locks;
    const task = Promise.resolve().then(() => locks?.request
      ? locks.request('bdmpos-sale-sync-v1', { ifAvailable: true }, lock => lock ? run() : undefined)
      : run());
    offlineSyncInFlight.current = task;
    try { return await task; }
    finally { if (offlineSyncInFlight.current === task) offlineSyncInFlight.current = null; }
  };
  useEffect(() => { let stopped = false; let syncTimer = null; let fullSyncTimer = null; const backgroundSync = async (force = false) => { if (stopped || backgroundSyncState.current.running) return; if (typeof navigator !== 'undefined' && navigator.onLine === false) { effectCallbacks.current.checkOfflineQueue?.(); return; } const now = Date.now(); if (now - backgroundSyncState.current.lastRun < 60000) return; backgroundSyncState.current.running = true; backgroundSyncState.current.lastRun = now; try { const hasOfflineOrders = readLocalArray('pos_offline_orders').length > 0; if (hasOfflineOrders) { await effectCallbacks.current.triggerOfflineSync?.(false); } if (!stopped && !hasOfflineOrders && force && await effectCallbacks.current.checkServerConnection?.()) { await Promise.allSettled([effectCallbacks.current.fetchProducts?.(), effectCallbacks.current.fetchCustomers?.(), effectCallbacks.current.fetchUsersAsCustomers?.(), effectCallbacks.current.fetchPickupOrders?.(), effectCallbacks.current.fetchStores?.()]); } } catch (err) { console.warn('[AUTO SYNC] achtergrond-sync mislukt:', err); } finally { backgroundSyncState.current.running = false; } }; const syncOfflineQueueOnly = async () => { if (stopped) return; if (!readLocalArray('pos_offline_orders').length) return; if (typeof navigator !== 'undefined' && navigator.onLine === false) return; try { const online = await effectCallbacks.current.checkServerConnection?.(); if (online) await effectCallbacks.current.triggerOfflineSync?.(false); } catch (err) { console.warn('[AUTO OFFLINE QUEUE] sync mislukt:', err); } }; const syncAllOfflineQueues = async () => { try { await syncOfflineQueueOnly(); await effectCallbacks.current.syncOfflinePickupActions?.(); } catch (err) { console.warn('[AUTO QUEUE] sync mislukt:', err); } }; backgroundSync(true); syncTimer = setInterval(syncAllOfflineQueues, 5000); fullSyncTimer = setInterval(() => backgroundSync(true), 300000); const wake = () => { if (!document.hidden) backgroundSync(true); }; const online = () => syncAllOfflineQueues(); const offlineOrderAdded = () => { if (!stopped) syncAllOfflineQueues(); }; window.addEventListener('online', online); window.addEventListener('focus', wake); window.addEventListener('pos:offline-order-added', offlineOrderAdded); document.addEventListener('visibilitychange', wake); return () => { stopped = true; clearInterval(syncTimer); clearInterval(fullSyncTimer); window.removeEventListener('online', online); window.removeEventListener('focus', wake); window.removeEventListener('pos:offline-order-added', offlineOrderAdded); document.removeEventListener('visibilitychange', wake); }; }, []);
  useEffect(() => {
    if (!serverOnline || !currentUser || !selectedStore) return;
    if (readLocalArray('pos_offline_orders').length) {
      effectCallbacks.current.triggerOfflineSync?.(false)?.catch(error => console.warn('[SERVER RECOVERY]', error));
    }
  }, [serverOnline, currentUser?.id, selectedStore?.id]);

  const checkOfflineQueue = () => { try { updateQueueCount(readSaleQueue(localStorage)); } catch (error) { setCheckoutStatus({ success: false, message: error.message }); } };
  useEffect(() => {
    const refreshLocalState = event => {
      checkOfflineQueue();
      const stored = localStorage.getItem('pos_selected_store') || localStorage.getItem('selectedStore');
      let storeId = String(selectedStore?.id || selectedStore?.store_id || 1);
      if (stored) {
        try {
          const savedStore = JSON.parse(stored);
          storeId = String(savedStore.id || savedStore.store_id || 1);
          setSelectedStore(savedStore);
        } catch (_) {}
      }
      if (event?.detail?.storeId && String(event.detail.storeId) !== storeId) return;
      const cached = readLocalArray('pos_cached_products_' + storeId, []);
      if (cached.length || localStorage.getItem('pos_cached_products_' + storeId)) setProducts(cached);
    };
    window.addEventListener('storage', refreshLocalState);
    window.addEventListener('pos:ajax-refresh', refreshLocalState);
    window.addEventListener('pos:inventory-synced', refreshLocalState);
    return () => {
      window.removeEventListener('storage', refreshLocalState);
      window.removeEventListener('pos:ajax-refresh', refreshLocalState);
      window.removeEventListener('pos:inventory-synced', refreshLocalState);
    };
  }, [selectedStore?.id, selectedStore?.store_id]);
  const fetchStores = async () => { try { const res = await fetchWithServerCheck('/api/admin/store', {}, 15000); const data = await res.json(); if (!res.ok || !data.success || !Array.isArray(data.stores)) throw new Error(data.error || 'Toegankelijke filialen konden niet worden opgehaald.'); const parsedStores = data.stores.map(s => ({ ...s, payment_methods: parsePaymentMethods(s.payment_methods) })); setAllStores(parsedStores); localStorage.removeItem('admin_cached_stores'); const storeStr = localStorage.getItem('selectedStore') || localStorage.getItem('pos_selected_store'); if (storeStr) { try { const savedStoreObj = JSON.parse(storeStr); const matchedCurrent = parsedStores.find(st => String(st.id || st.store_id) === String(savedStoreObj.id || savedStoreObj.store_id)); if (matchedCurrent) handleSelectStore(matchedCurrent, false); else { localStorage.removeItem('selectedStore'); localStorage.removeItem('pos_selected_store'); setSelectedStore(null); setProducts([]); setCatalogCategoryRules({}); router.replace('/select-store'); } } catch (_) { localStorage.removeItem('selectedStore'); localStorage.removeItem('pos_selected_store'); setSelectedStore(null); setProducts([]); setCatalogCategoryRules({}); router.replace('/select-store'); } } else if (parsedStores.length === 1) handleSelectStore(parsedStores[0], false); else if (!parsedStores.length) { setSelectedStore(null); setProducts([]); setCatalogCategoryRules({}); } } catch (err) { console.error('Fout bij ophalen toegankelijke filialen:', err); setAllStores([]); localStorage.removeItem('admin_cached_stores'); } };
  const handleSyncData = async () => {
    if (isSyncing) return;
    setIsSyncing(true);
    try {
      // Resolve the active branch before requesting its catalog; parallel store/product
      // requests could race and send a missing or previous store_id.
      await fetchStores();
      let storeId = selectedStore?.id || selectedStore?.store_id || null;
      try { const saved = JSON.parse(localStorage.getItem('selectedStore') || localStorage.getItem('pos_selected_store') || 'null'); storeId = saved?.id || saved?.store_id || storeId; } catch (_) {}
      if (!storeId) throw new Error('Selecteer eerst een filiaal voordat je synchroniseert.');
      const productsOk = await fetchProducts(true, String(storeId));
      if (!productsOk) throw new Error('De productcatalogus kon niet worden bijgewerkt. Controleer de verbinding met de POS-server en probeer opnieuw.');
      await Promise.allSettled([fetchCustomers(), fetchUsersAsCustomers(), fetchPickupOrders()]);
      await triggerOfflineSync(false);
      notify('success', 'Synchronisatie voltooid. Producten zijn opnieuw opgehaald voor het geselecteerde filiaal.');
    } catch (err) {
      console.error('[MANUAL SYNC] mislukt:', err);
      notify('error', 'Synchronisatie niet gelukt: ' + (err?.message || 'De POS-server of WooCommerce is tijdelijk niet bereikbaar. Je bestaande productcache is behouden.'));
    } finally { setIsSyncing(false); }
  };
  const fetchQuickStock = async (orderItems = []) => {
    const ids = [...new Set(orderItems.map(item => Number(item.product_id || item.id)).filter(id => Number.isInteger(id) && id > 0 && !String(id).startsWith('custom_')))].slice(0, 40);
    if (!ids.length) return;
    try {
      const res = await fetchWithServerCheck(`/api/woocommerce/stock?ids=${ids.join(',')}&store_id=${encodeURIComponent(selectedStore?.id || selectedStore?.store_id || 1)}`, {}, 9000);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success || !Array.isArray(data.products)) return;
      setProducts(previous => {
        const updated = previous.map(product => {
          const fresh = data.products.find(item => Number(item.id) === Number(product.id));
          if (!fresh) return product;
          const freshVars = Array.isArray(fresh.variations_data) ? fresh.variations_data : [];
          const variationsData = (product.variations_data || []).map(variation => {
            const v = freshVars.find(item => Number(item.id) === Number(variation.id || variation.variation_id));
            return v ? { ...variation, stock_quantity: v.stock_quantity, in_stock: v.in_stock } : variation;
          });
          return { ...product, stock_quantity: fresh.stock_quantity, in_stock: fresh.in_stock, variations_data: variationsData };
        });
        try {
          localStorage.setItem('pos_cached_products_' + String(selectedStore?.id || selectedStore?.store_id || 1), JSON.stringify(updated));
          localStorage.setItem('admin_products', JSON.stringify(updated));
          localStorage.setItem('pos_cached_products_updated_at_' + String(selectedStore?.id || selectedStore?.store_id || 1), String(Date.now()));
        } catch (_) {}
        return updated;
      });
      window.dispatchEvent(new CustomEvent('pos:inventory-synced', { detail: { quick: true, products: data.products, storeId: String(selectedStore?.id || selectedStore?.store_id || 1) } }));
    } catch (err) {
      console.warn('[QUICK STOCK SYNC] voorraad blijft uit cache tot volgende sync:', err);
    }
  };
  const fetchProducts = async (requireFresh = false, requestedStoreId = null) => {
    const storedSelection = (() => { try { return JSON.parse(localStorage.getItem('selectedStore') || localStorage.getItem('pos_selected_store') || 'null'); } catch (_) { return null; } })();
    const selectedId = requestedStoreId || selectedStore?.id || selectedStore?.store_id || storedSelection?.id || storedSelection?.store_id;
    if (!selectedId) {
      setProducts([]);
      setCatalogCategoryRules({});
      setCatalogCategories([]);
      return false;
    }
    const storeId = String(selectedId);
    const cacheKey = 'pos_cached_products_' + storeId;
    // Never fall back to the old shared cache: it may contain products excluded
    // for another branch. Only this branch's own cache is safe to display.
    const cached = readLocalArray(cacheKey, []);
    if (cached.length || localStorage.getItem(cacheKey)) setProducts(cached);
    let cachedCategories = [];
    try {
      cachedCategories = JSON.parse(localStorage.getItem('pos_catalog_categories_' + storeId) || '[]');
      if (!Array.isArray(cachedCategories)) cachedCategories = [];
      setCatalogCategories(cachedCategories);
    } catch (_) { setCatalogCategories([]); }
    // Reuse a recently synchronized branch catalog after reload only when
    // its category tree is also cached. Older product-only caches must refresh
    // once so the top-level category buttons can be reconstructed.
    const cacheTimeKey = 'pos_cached_products_updated_at_' + storeId;
    const cachedAt = Number(localStorage.getItem(cacheTimeKey) || 0);
    const cacheIsFresh = cached.length > 0 && cachedAt > 0 && Date.now() - cachedAt < 2 * 60 * 1000;
    if (!requireFresh && cacheIsFresh && cachedCategories.length > 0) return true;
    try {
      const params = new URLSearchParams({ store_id: storeId });
      // Normal page loads may use the warm server-side WooCommerce cache.
      // Only an explicit manual sync should force a fresh upstream request.
      if (requireFresh) params.set('refresh', '1');
      const res = await fetchWithServerCheck('/api/woocommerce/products?' + params.toString(), {}, requireFresh ? 90000 : 30000);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success || !Array.isArray(data.products) || (requireFresh && data.stale)) throw new Error(data.error || 'Product-sync mislukt.');
      setProducts(data.products);
      setCatalogCategoryRules(data.categoryRules || {});
      const receivedCategories = Array.isArray(data.catalogCategories) ? data.catalogCategories.map(category => ({ ...category, id: String(category.id), parent: String(category.parent || 0) })) : [];
      setCatalogCategories(receivedCategories);
      localStorage.setItem('pos_catalog_categories_' + storeId, JSON.stringify(receivedCategories));
      localStorage.setItem(cacheKey, JSON.stringify(data.products));
      localStorage.setItem(cacheTimeKey, String(data.stale ? (Date.parse(data.cached_at) || 0) : Date.now()));
      localStorage.setItem('pos_category_rules_' + storeId, JSON.stringify(data.categoryRules || {}));
      localStorage.setItem('admin_products', JSON.stringify(data.products));
      window.dispatchEvent(new CustomEvent('pos:inventory-synced', { detail: { products: data.products, storeId } }));
      return true;
    } catch (err) {
      console.warn('[PRODUCTS] Server niet bereikbaar; lokale productcache behouden.', err);
      if (requireFresh) throw err;
      return false;
    }
  };
  useEffect(() => {
    if (selectedStore?.id || selectedStore?.store_id) { setSelectedCategory('ALL'); effectCallbacks.current.fetchProducts?.(false); }
  }, [selectedStore?.id, selectedStore?.store_id]);

  const customerRequest = useRef(null);
  const customerRetryTimer = useRef(null);
  useEffect(() => () => clearTimeout(customerRetryTimer.current), []);
  const fetchCustomers = async () => {
    if (customerRequest.current) return customerRequest.current;
    customerRequest.current = (async () => {
      try {
        const res = await fetchWithServerCheck('/api/woocommerce/customers');
        const data = await res.json();
        if (res.ok && data.success && Array.isArray(data.customers)) {
          setCustomers(previous => [...data.customers, ...previous.filter(customer=>String(customer.id).startsWith('user_'))]);
        }
        if (data.loading || data.stale) {
          clearTimeout(customerRetryTimer.current);
          customerRetryTimer.current=setTimeout(()=>effectCallbacks.current.fetchCustomers?.(),15000);
        }
      } catch (err) { console.error('Fout bij ophalen klanten:', err); }
    })().finally(()=>{customerRequest.current=null;});
    return customerRequest.current;
  };
  const fetchUsersAsCustomers = async () => { try { const res = await fetchWithServerCheck('/api/admin/users'); const data = await res.json(); if (data.success && data.users) { const staffAsCustomers = data.users.map(u => ({ id: `user_${u.id}`, username: u.username || '', user_login: u.username || '', first_name: u.username || '', last_name: u.role ? `(${u.role})` : '(Gebruiker)', email: u.email || `${u.username}@bendemen.local` })); setCustomers(prev => { const existingIds = new Set(prev.map(c => String(c.id))); const merged = [...prev, ...staffAsCustomers.filter(s => !existingIds.has(String(s.id)))]; localStorage.setItem('pos_cached_customers', JSON.stringify(merged)); return merged; }); } } catch (err) { console.error('Fout bij ophalen gebruikers:', err); } };
  const fetchPickupOrders = async () => { const storeId = String(selectedStore?.id || selectedStore?.store_id || 1); const pickupId = selectedStore?.pickup_id ? String(selectedStore.pickup_id) : ''; const cacheKey = 'pos_cached_pickup_orders_' + storeId; const cached = readLocalArray(cacheKey); setPickupOrders(cached); try { setLoadingPickup(true); const params = new URLSearchParams({ store_id: storeId }); if (pickupId) params.set('pickup_id', pickupId); const res = await fetchWithServerCheck('/api/woocommerce/pickup-order?' + params.toString(), {}, 35000); const data = await res.json().catch(() => ({})); if (!res.ok || !data.success || !Array.isArray(data.orders)) throw new Error(data.error || 'Afhaalbestellingen ophalen mislukt.'); const orders = data.orders; setPickupOrders(orders); localStorage.setItem(cacheKey, JSON.stringify(orders)); } catch (err) { console.warn('[PICKUP] Server niet bereikbaar; filiaalcache behouden.', err); } finally { setLoadingPickup(false); } };
  const syncOfflinePickupActions = async () => { const queue = readLocalArray('pos_offline_pickup_actions'); if (!queue.length || (typeof navigator !== 'undefined' && navigator.onLine === false)) return; const remaining = []; for (const action of queue) { try { const res = await fetchWithServerCheck('/api/woocommerce/pickup-order', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order_id: action.orderId, status: action.status || 'completed', payment_method: action.paymentMethod || 'cash' }) }, 90000); const data = await res.json().catch(() => ({})); if (!(res.ok && data.success)) remaining.push(action); } catch (_) { remaining.push(action); } } if (remaining.length) localStorage.setItem('pos_offline_pickup_actions', JSON.stringify(remaining)); else localStorage.removeItem('pos_offline_pickup_actions'); if (!remaining.length) await fetchPickupOrders(); };
  const handleMarkAsPickedUp = async (orderId, paymentMethod) => {
    // Keep alerts deferred even after closing the pickup payment dialog.
    setPickupPaymentsInFlight(count => count + 1);
    try {
      const method = paymentMethod === 'manual_pin' ? 'manual_pin' : 'cash'; setPickupCheckout(null); setPickupOrders(prev => prev.filter(o => o.id !== orderId)); try { const res = await fetchWithServerCheck('/api/woocommerce/pickup-order', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order_id: orderId, status: 'completed', payment_method: method }) }, 90000); const data = await res.json().catch(() => ({})); if (res.ok && data.success) { localStorage.setItem('pos_cached_pickup_orders_' + String(selectedStore?.id || selectedStore?.store_id || 1), JSON.stringify(pickupOrders.filter(o => o.id !== orderId))); notify('success', `Bestelling #${orderId} is afgerekend en afgerond.`); } else throw new Error(data.error || 'Onbekende fout'); } catch (err) { const queue = readLocalArray('pos_offline_pickup_actions'); if (!queue.some(a => String(a.orderId) === String(orderId))) queue.push({ orderId, status: 'completed', paymentMethod: method, timestamp: new Date().toISOString() }); localStorage.setItem('pos_offline_pickup_actions', JSON.stringify(queue)); localStorage.setItem('pos_cached_pickup_orders_' + String(selectedStore?.id || selectedStore?.store_id || 1), JSON.stringify(pickupOrders.filter(o => o.id !== orderId))); notify('warning', `Serverbevestiging ontbreekt. Afhaalbestelling #${orderId} blijft in de wachtrij en wordt automatisch gesynchroniseerd. Betaal niet opnieuw.`); }
    } finally {
      setPickupPaymentsInFlight(count => Math.max(0, count - 1));
    }
  };
  const handleLogout = () => { localStorage.removeItem('pos_user'); localStorage.removeItem('pos_token'); localStorage.removeItem('pos_cart'); localStorage.removeItem('pos_selected_customer'); localStorage.removeItem('selectedStore'); localStorage.removeItem('pos_selected_store'); localStorage.removeItem('admin_cached_stores'); router.replace('/login'); };
  const getProductCategory = product => {
    const assigned = Array.isArray(product.categories) ? product.categories.filter(category => category && category.id != null) : [];
    if (!assigned.length) return 'Overige';
    const primaryId = Number(product.primary_category_id || product.primary_category?.id || 0);
    // Category priority is the explicit POS rule: the highest priority wins.
    // WooCommerce's primary category is only a tie-breaker when priorities match.
    return [...assigned].sort((a, b) => {
      const priorityA = Number(catalogCategoryRules[String(a.id)]?.priority) || 0;
      const priorityB = Number(catalogCategoryRules[String(b.id)]?.priority) || 0;
      return priorityB - priorityA ||
        (Number(b.id) === primaryId ? 1 : 0) - (Number(a.id) === primaryId ? 1 : 0) ||
        String(a.name || '').localeCompare(String(b.name || ''));
    })[0]?.name || 'Overige';
  };
  // Server applies this branch's exclusions; legacy name-based filters caused incorrect hiding.
  const activeProducts = products;
  const { categoriesList, getCategoryTreeIds, getAssignedCategoryIds } = useMemo(() => {
    const categoryById = new Map(catalogCategories.map(category => [String(category.id), category]));
    const childCategoryIds = new Map();
    catalogCategories.forEach(category => {
      const parentId = String(category.parent || '0');
      if (!childCategoryIds.has(parentId)) childCategoryIds.set(parentId, []);
      childCategoryIds.get(parentId).push(String(category.id));
    });
    const getCategoryTreeIds = categoryId => {
      const result = [String(categoryId)];
      const visited = new Set(result);
      for (let index = 0; index < result.length; index += 1) {
        (childCategoryIds.get(result[index]) || []).forEach(childId => {
          if (!visited.has(childId)) { visited.add(childId); result.push(childId); }
        });
      }
      return result;
    };
    const getAssignedCategoryIds = product => {
      const ids = (Array.isArray(product.categories) ? product.categories : [])
        .map(category => String(category?.id ?? category))
        .filter(id => id && id !== 'undefined' && id !== 'null');
      const primaryId = product.primary_category_id || product.primary_category?.id;
      if (primaryId) ids.push(String(primaryId));
      return [...new Set(ids)];
    };
    const topLevelCategories = catalogCategories.filter(category => {
      const parentId = String(category.parent || '0');
      return parentId === '0' || !categoryById.has(parentId);
    });
    const categoriesFromTree = topLevelCategories
      .map(category => {
        const treeIds = new Set(getCategoryTreeIds(category.id));
        const categoryRule = catalogCategoryRules[String(category.id)];
        const count = categoryRule?.excluded === true
          ? 0
          : activeProducts.filter(product => getAssignedCategoryIds(product).some(id => treeIds.has(id))).length;
        return { id: String(category.id), name: category.name || 'Categorie', count };
      })
      .filter(category => category.count > 0);
  
    // Never infer a category's parent from product assignments: products only
    // carry category IDs/names, not the hierarchy. If the full WooCommerce tree
    // is unavailable, keep the category bar empty until refresh rather than
    // accidentally exposing every subcategory as a top-level button.
    const categoriesList = categoriesFromTree.sort((a, b) =>
      (Number(catalogCategoryRules[String(b.id)]?.priority) || 0) - (Number(catalogCategoryRules[String(a.id)]?.priority) || 0) ||
      a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
    );
    return { categoriesList, getCategoryTreeIds, getAssignedCategoryIds };
  }, [products,catalogCategories,catalogCategoryRules]);
  const categoryLabels = useMemo(() => new Map(products.map(product=>[product.id,getProductCategory(product)])),[products,catalogCategoryRules]);
  const handleProductClick = product => { const productVariations = Array.isArray(product.variations_data) && product.variations_data.length ? product.variations_data : (Array.isArray(product.variations) && typeof product.variations[0] === 'object' ? product.variations : []); if (productVariations.length) { setSelectedProductForVariations({ ...product, variations_data: productVariations }); return; } const stock = product.stock_quantity; const price = parseFloat(product.price || 0); if (stock !== null && stock !== undefined && Number(stock) <= 0) { setStockWarningModal({ show: true, product, variation: null, price, cartItemId: null, quantityDelta: 1 }); return; } if (product.price === '' || product.price === null || (price === 0 && !product.is_fixed_zero)) { setOpenAmountProduct(product); setCustomPriceInput(''); return; } addToCart(product, price); };
  const handleConfirmOpenAmount = () => { const price = parseFloat(customPriceInput); if (isNaN(price) || price < 0) { notify('warning', 'Voer een geldig bedrag in (0 of hoger).'); return; } const stock = openAmountProduct.stock_quantity; if (stock !== null && stock !== undefined && Number(stock) <= 0) { setStockWarningModal({ show: true, product: openAmountProduct, variation: null, price }); setOpenAmountProduct(null); setCustomPriceInput(''); return; } const openAmountId = `${openAmountProduct.id}_open_${price.toFixed(2)}`; addToCartCustom({ ...openAmountProduct, id: openAmountId, product_id: openAmountProduct.id, variation_id: 0, price, name: openAmountProduct.name, is_open_amount: true }); setOpenAmountProduct(null); setCustomPriceInput(''); };
  const handleAddCustomItem = () => { if (!customItem.name || customItem.price === '') { notify('warning', 'Vul een naam en bedrag in.'); return; } const price = parseFloat(customItem.price); if (isNaN(price) || price < 0) { notify('warning', 'Voer een geldig bedrag in.'); return; } addToCartCustom({ id: `custom_${Date.now()}`, product_id: 0, variation_id: 0, name: customItem.name, price, quantity: 1 }); setCustomItem({ name: '', price: '' }); setShowCustomModal(false); };
  const handleSelectVariation = variation => { const price = parseFloat(variation.price || selectedProductForVariations.price || 0); if (variation.stock_quantity !== null && variation.stock_quantity !== undefined && Number(variation.stock_quantity) <= 0) { setSelectedProductForVariations(null); setStockWarningModal({ show: true, product: selectedProductForVariations, variation, price, cartItemId: null, quantityDelta: 1 }); return; } const attr = formatAttributes(variation.attributes) || `Variatie #${variation.id}`; addToCartCustom({ ...selectedProductForVariations, ...variation, id: `${selectedProductForVariations.id}_var_${variation.id}`, product_id: selectedProductForVariations.id, variation_id: variation.id, name: `${selectedProductForVariations.name} - ${attr}`, price }); setSelectedProductForVariations(null); };
  const handleConfirmStockWarning = () => { const { product, variation, price, cartItemId, quantityDelta = 1 } = stockWarningModal; if (cartItemId) { setCart(prev => prev.map(item => item.id === cartItemId ? { ...item, quantity: item.quantity + quantityDelta } : item)); } else if (variation) { const attr = formatAttributes(variation.attributes) || `Variatie #${variation.id}`; addToCartCustom({ ...product, ...variation, id: `${product.id}_var_${variation.id}`, product_id: product.id, variation_id: variation.id, name: `${product.name} - ${attr}`, price }, true); } else { const isOpenAmount = product?.price === '' || product?.price === null || (parseFloat(product?.price || 0) === 0 && !product?.is_fixed_zero); if (isOpenAmount) { const openAmountId = `${product.id}_open_${Number(price || 0).toFixed(2)}`; addToCartCustom({ ...product, id: openAmountId, product_id: product.id, variation_id: 0, price: Number(price || 0), name: product.name, is_open_amount: true }, true); } else addToCart(product, price, true); } setStockWarningModal({ show: false, product: null, variation: null, price: 0, cartItemId: null, quantityDelta: 1 }); };
  const getStockLimit = item => { const stock = item?.stock_quantity; if (stock === null || stock === undefined || stock === '') return null; const parsed = Number(stock); return Number.isFinite(parsed) ? parsed : null; };
  const addToCart = (product, overridePrice = null, bypassStockWarning = false) => { const finalPrice = overridePrice !== null ? overridePrice : parseFloat(product.price || 0); setCart(prev => { const existing = prev.find(item => item.id === product.id); const currentQuantity = existing?.quantity || 0; const stockLimit = getStockLimit(product); if (!bypassStockWarning && stockLimit !== null && currentQuantity + 1 > stockLimit) { setStockWarningModal({ show: true, product, variation: null, price: finalPrice, cartItemId: existing?.id || null, quantityDelta: 1 }); return prev; } if (existing) return prev.map(item => item.id === product.id ? { ...item, quantity: item.quantity + 1 } : item); return [...prev, { ...product, price: finalPrice, quantity: 1, product_id: product.id, variation_id: 0 }]; }); };
  const addToCartCustom = (cartItem, bypassStockWarning = false) => { setCart(prev => { const existing = prev.find(item => item.id === cartItem.id); const currentQuantity = existing?.quantity || 0; const stockLimit = getStockLimit(cartItem); if (!bypassStockWarning && stockLimit !== null && currentQuantity + 1 > stockLimit) { setStockWarningModal({ show: true, product: cartItem, variation: cartItem.variation_id ? cartItem : null, price: Number(cartItem.price || 0), cartItemId: existing?.id || null, quantityDelta: 1 }); return prev; } if (existing) return prev.map(item => item.id === cartItem.id ? { ...item, quantity: item.quantity + 1 } : item); return [...prev, { ...cartItem, quantity: 1 }]; }); };
  const updateQuantity = (id, delta) => setCart(prev => { const item = prev.find(entry => entry.id === id); if (!item) return prev; if (delta > 0) { const stockLimit = getStockLimit(item); if (stockLimit !== null && item.quantity + delta > stockLimit) { setStockWarningModal({ show: true, product: item, variation: item.variation_id ? item : null, price: Number(item.price || 0), cartItemId: id, quantityDelta: delta }); return prev; } } return prev.map(entry => entry.id === id ? { ...entry, quantity: entry.quantity + delta } : entry).filter(entry => entry.quantity > 0); });
  const subtotal = cart.reduce((acc, item) => acc + parseFloat(item.price || 0) * item.quantity, 0);
  let manualDiscountAmount = 0; if (discountType === 'percentage') manualDiscountAmount = subtotal * parseFloat(discountValue || 0) / 100; else if (discountType === 'fixed') manualDiscountAmount = parseFloat(discountValue || 0);
  const totalDiscount = Math.min(subtotal, manualDiscountAmount + parseFloat(redeemedDiscount || 0)); const finalTotal = Math.max(0, subtotal - totalDiscount); const cashGivenFloat = parseFloat(cashGiven) || 0; const changeDue = Math.max(0, cashGivenFloat - finalTotal);
  const handleRedeemPoints = async () => { const pts = parseInt(pointsToRedeem) || 0; if (pts <= 0) { setRedeemedDiscount(0); return; } if (!selectedCustomer) { notify('warning', 'Koppel eerst een klant voordat je punten kunt inwisselen.'); return; } try { const res = await fetchWithServerCheck('/api/woocommerce/points', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ customerId: selectedCustomer.id, pointsToRedeem: pts, action: 'redeem' }) }); const data = await res.json(); if (data.success) setRedeemedDiscount(data.discountAmount); else notify('error', data.message || 'Fout bij inwisselen punten.'); } catch (_) { setRedeemedDiscount((pts * 0.05).toFixed(2)); } };
  const handleOpenPaymentModal = () => {
    if (checkoutInFlight.current) return;
    try {
      const queued = readSaleQueue(localStorage);
      if (paidJournalRef.current || readSaleJournal(localStorage)) {
        // Resolve an earlier payment BEFORE asking for a new one.
        executeCheckout(true);
        return;
      }
      if (!cart.length) { notify('warning', 'Winkelmand is leeg.'); return; }
      if (cart.some(item => !Number.isFinite(Number(item.price)) || Number(item.price) < 0 || !Number.isFinite(Number(item.quantity)) || Number(item.quantity) <= 0 ||
        (!String(item.id || '').startsWith('custom_') && (!Number.isInteger(Number(item.product_id || item.id)) || Number(item.product_id || item.id) <= 0)))) {
        throw new Error('Controleer de artikelen, prijzen en aantallen voordat je betaalt.');
      }
      if (![subtotal, manualDiscountAmount, Number(redeemedDiscount || 0), finalTotal].every(n => Number.isFinite(n) && n >= 0) ||
          Math.round(manualDiscountAmount * 100) + Math.round(Number(redeemedDiscount || 0) * 100) > Math.round(subtotal * 100)) {
        throw new Error('Controleer de korting voordat je betaalt.');
      }
      if (Number(redeemedDiscount || 0) > 0 && queued.some(order => String(order.customerId) === String(selectedCustomer?.id) && Number(order.totals?.pointsUsed || 0) > 0)) {
        throw new Error('Voor deze klant wacht nog een punteninwisseling op bevestiging. Gebruik geen tweede puntenkorting totdat deze is verwerkt.');
      }
    } catch (error) {
      notify('error', error.message);
      return;
    }
 const methods = selectedStore?.payment_methods || { sumup: true, manual_pin: true, cash: true }; const storeId = String(selectedStore?.id || selectedStore?.store_id || 1); let validMethod = paymentMethodByStore[storeId] || selectedPaymentMethod; const valid = (validMethod === 'sumup' && methods.sumup !== false) || (validMethod === 'manual_pin' && methods.manual_pin !== false) || (validMethod === 'cash' && methods.cash !== false); if (!valid) validMethod = methods.sumup !== false ? 'sumup' : methods.manual_pin !== false ? 'manual_pin' : 'cash'; setSelectedPaymentMethod(validMethod); setCashGiven(finalTotal.toFixed(2)); setShowPaymentModal(true); };
  const triggerPrintReceipt = async orderData => {
    try {
      const response = await fetchWithServerCheck('/api/pos/print-receipt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(orderData) });
      if (!response.ok) throw new Error(`Printserver HTTP ${response.status}`);
      const html = await response.text();
      const printWindow = window.open('', '_blank', 'width=400,height=600');
      if (!printWindow) { notify('warning', 'Sta pop-ups toe om de bon te kunnen printen.'); return; }
      printWindow.document.write(html);
      printWindow.document.close();
      printWindow.focus();
      // A native print dialog may outlive print() on some browsers. Wait
      // for afterprint or closure of the receipt window before showing alerts.
      await new Promise(resolve => {
        let printTimer, closedTimer, finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(printTimer);
          clearInterval(closedTimer);
          try { printWindow.removeEventListener('afterprint', finish); } catch {}
          resolve();
        };
        printWindow.addEventListener('afterprint', finish, { once: true });
        closedTimer = setInterval(() => {
          if (printWindow.closed) finish();
        }, 500);
        printTimer = setTimeout(() => {
          try {
            if (printWindow.closed) finish();
            else printWindow.print();
          } catch (error) {
            notify('error', 'Bon printen mislukt: ' + (error.message || 'onbekende fout'));
            finish();
          }
        }, 250);
      });
    } catch (err) {
      console.error('Fout bij afdrukken van bon:', err);
      notify('error', 'Bon printen mislukt: ' + (err.message || 'onbekende fout'));
    }
  };
  const handleReceiptChoice = async print => {
    const receipt = completedOrderForReceipt;
    if (print && receipt) setReceiptPrinting(true);
    setCompletedOrderForReceipt(null);
    if (print && receipt) {
      try { await triggerPrintReceipt(receipt); }
      finally { setReceiptPrinting(false); }
    }
  };
  const processSumUpPayment = async (amount, storeId) => {
    const res = await fetchWithServerCheck('/api/sumup/proxy?action=pay', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ totalAmount: amount, storeId }) }, 150000);
    const data = await res.json();
    if (!res.ok || !data.success) {
      const error = new Error(data.error || 'SumUp heeft de betaling niet bevestigd.');
      error.definitivelyUnpaid = data.pending !== true && ['FAILED', 'CANCELLED'].includes(String(data.status || '').toUpperCase());
      throw error;
    }
    return data;
  };
  const handleInitiatePayment = () => { if (selectedPaymentMethod === 'cash' && cashGivenFloat < finalTotal) { notify('warning', 'Het ingegeven contante bedrag is lager dan het totaalbedrag.'); return; } if (selectedPaymentMethod === 'sumup' && finalTotal < 1) { notify('warning', 'SumUp-betalingen moeten minimaal €1,00 zijn.'); return; } if (selectedPaymentMethod === 'manual_pin') { setShowPaymentModal(false); setShowManualPinConfirm(true); return; } executeCheckout(); };
  const executeCheckout = async (resumeOnly = false) => {
    if (checkoutInFlight.current) return;
    checkoutInFlight.current = true;
    setLoading(true);
    const run = async () => {
    setShowPaymentModal(false);
    setShowManualPinConfirm(false);
    setCheckoutStatus(null);

    const orderPayloadBase = {
      orderItems: cart,
      paymentMethod: selectedPaymentMethod,
      storeId: selectedStore?.id || 1,
      cashierId: currentUser?.id || 1,
      customerId: selectedCustomer ? selectedCustomer.id : 0,
      totals: {
        subtotal,
        discountAmount: manualDiscountAmount,
        pointsDiscount: parseFloat(redeemedDiscount || 0),
        pointsUsed: parseInt(pointsToRedeem || 0),
        totalPaid: finalTotal
      },
      cashDetails: selectedPaymentMethod === 'cash'
        ? { cashGiven: cashGivenFloat.toFixed(2), changeDue: changeDue.toFixed(2) }
        : null
    };

    let journal;
    try {
      readSaleQueue(localStorage);
      journal = paidJournalRef.current || readSaleJournal(localStorage);
      if (resumeOnly === true && !journal) return;

      if (journal?.paymentState === 'awaiting_sumup') {
        // A previous terminal result was not received. Never initiate a
        // second payment until the cashier has verified the terminal.
        if (window.confirm('Er staat een eerdere SumUp-betaling open. Controleer eerst de betaalterminal en het bedrag. Is deze eerdere betaling DEFINITIEF geslaagd?')) {
          journal = { ...journal, paymentState: 'confirmed' };
          paidJournalRef.current = journal;
        } else {
          if (window.confirm('Is deze eerdere SumUp-betaling aantoonbaar mislukt of geannuleerd, zonder afschrijving? Kies Annuleren bij twijfel.')) {
            await discardUnpaidJournal(localStorage, navigator.locks, journal.clientOrderId);
            setCheckoutStatus({ type: 'warning', message: 'Niet-betaalde registratie afgesloten. Controleer de winkelmand voordat je opnieuw betaalt.' });
          } else {
            setCheckoutStatus({ success: false, message: 'Betaalresultaat onzeker. Vraag de manager om hulp en betaal niet opnieuw.' });
          }
          return;
        }
      }

      if (journal && (resumeOnly === true || saleFingerprint(journal.orderPayload) !== saleFingerprint(orderPayloadBase))) {
        // The previous journal represents a different sale. Preserve it and
        // the current basket; don't charge or overwrite an earlier payment.
        if (journal.paymentState === 'confirmed' || (!journal.paymentState && window.confirm('Controleer de eerdere betaalregistratie. Is deze bestelling al betaald en mag uitsluitend de bestelregistratie opnieuw worden gesynchroniseerd?'))) {
          const recovered = await confirmAndQueueSale(localStorage, navigator.locks, journal);
          paidJournalRef.current = null;
          updateQueueCount(recovered.queue);
          if (recovered.sameCart) { setCart([]); setSelectedCustomer(null); }
          window.dispatchEvent(new CustomEvent('pos:offline-order-added'));
          setCheckoutStatus({ success: true, message: 'Eerdere betaalde bestelling veilig opgeslagen. Controleer de huidige winkelmand voordat je verdergaat.' });
        } else {
          setCheckoutStatus({ success: false, message: 'Er staat een eerdere betaalregistratie open. Vraag de manager om hulp. Betaal niet opnieuw.' });
        }
        return;
      }

      if (!journal) {
        const clientOrderId = 'pos-' + (globalThis.crypto?.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2, 12));
        const orderPayload = { ...orderPayloadBase, created_at: new Date().toISOString(), clientOrderId };
        journal = { clientOrderId, orderPayload, paymentState: selectedPaymentMethod === 'sumup' ? 'awaiting_sumup' : 'confirmed' };
        if (selectedPaymentMethod === 'sumup') {
          // Record the attempt before sending it to the terminal. If the
          // browser crashes, the next cashier must verify the payment.
          await beginSaleJournal(localStorage, navigator.locks, journal);
          try {
            await processSumUpPayment(finalTotal.toFixed(2), selectedStore?.id || selectedStore?.store_id || 1);
          } catch (sumupError) {
            if (sumupError.definitivelyUnpaid) await discardUnpaidJournal(localStorage, navigator.locks, clientOrderId);
            setCheckoutStatus({ success: false, message: sumupError.definitivelyUnpaid ? 'SumUp-betaling niet geslaagd. ' + sumupError.message : 'SumUp-resultaat niet bevestigd. Controleer eerst de terminal. Betaal niet opnieuw. ' + sumupError.message });
            return;
          }
          journal = { ...journal, paymentState: 'confirmed' };
        }
      }

      // Existing journals from older versions were written only after payment.
      // Reuse the same ID; never send another SumUp payment for this sale.
      journal = { ...journal, paymentState: 'confirmed' };
      paidJournalRef.current = journal;
      const { queue } = await confirmAndQueueSale(localStorage, navigator.locks, journal);
      paidJournalRef.current = null;

      // No server request is awaited before releasing the checkout.
      const orderPayload = journal.orderPayload;
      updateQueueCount(queue);
      const changeText = orderPayload.paymentMethod === 'cash' && Number(orderPayload.cashDetails?.changeDue) > 0
        ? ' (Wisselgeld: €' + Number(orderPayload.cashDetails.changeDue).toFixed(2) + ')' : '';
      const offline = navigator.onLine === false || getPosConnectionSnapshot().status === 'offline';
      setCheckoutStatus({ type: offline ? 'warning' : 'success', message: offline
        ? 'Offline opgeslagen. Wordt automatisch gesynchroniseerd.' + changeText
        : 'Betaling bevestigd, bestelling veilig opgeslagen. U kunt de volgende klant helpen.' + changeText });
      setCompletedOrderForReceipt({
        order: orderPayload, store: selectedStore, cashier: currentUser,
        paymentDetails: {
          method: orderPayload.paymentMethod,
          cashGiven: orderPayload.paymentMethod === 'cash' ? Number(orderPayload.cashDetails?.cashGiven) : null,
          changeDue: orderPayload.paymentMethod === 'cash' ? Number(orderPayload.cashDetails?.changeDue) : null
        }
      });
      setCart([]);
      setSelectedCustomer(null);
      setPointsToRedeem(0);
      setRedeemedDiscount(0);
      setDiscountType('none');
      setDiscountValue(0);
      setCashGiven('');
      // Existing five-second retry and online/focus listeners keep working
      // after a reload; start the first attempt immediately while online.
      window.dispatchEvent(new CustomEvent('pos:offline-order-added'));
      if (navigator.onLine !== false) {
        triggerOfflineSync(false).catch(err => console.warn('[PAID CHECKOUT SYNC]', err));
      }
    } catch (err) {
      // If payment was confirmed, the in-memory journal also prevents a
      // duplicate terminal charge if the local disk is temporarily full.
      setCheckoutStatus({ success: false, message: 'Bestelling kon niet veilig worden opgeslagen. Winkelmand blijft behouden. Vraag de manager om hulp en betaal niet opnieuw. ' + err.message });
    }
    };
    try {
      // Prevent a second checkout in another tab while a SumUp result is
      // still outstanding. Queue storage has its own independent short lock.
      if (navigator.locks?.request) {
        await navigator.locks.request('bdmpos-checkout-payment-v1', { ifAvailable: true }, lock => {
          if (!lock) { notify('warning', 'Er wordt in een ander venster een betaling verwerkt. Betaal niet opnieuw.'); return; }
          return run();
        });
      } else {
        await run();
      }
    } finally {
      checkoutInFlight.current = false;
      setLoading(false);
    }
  };
  const storeDisplayName = selectedStore?.store_name || selectedStore?.name || 'Selecteer Filiaal';
  const filteredPickupOrders = pickupOrders.filter(order => !selectedStore?.pickup_id || order.shipping_lines?.some(s => s.meta_data?.some(m => m.key === 'pickup_location_id' && m.value === String(selectedStore.pickup_id))));
  const filteredProducts = useMemo(() => {
    if (!selectedStore) return [];
    const search = searchQuery.toLowerCase();
    const selectedTreeIds = selectedCategory==='ALL' ? null : new Set(getCategoryTreeIds(selectedCategory));
    return products.filter(product => String(product.name || '').toLowerCase().includes(search) &&
      (!selectedTreeIds || getAssignedCategoryIds(product).some(id=>selectedTreeIds.has(id))));
  }, [products,Boolean(selectedStore),searchQuery,selectedCategory,getCategoryTreeIds,getAssignedCategoryIds]);
  const filteredCustomers = useMemo(() => {
    const search = customerSearch.toLowerCase();
    if (!search) return [];
    const found = [];
    for (const customer of customers) {
      if (`${customer.first_name || ''} ${customer.last_name || ''} ${customer.email || ''} ${customer.username || ''} ${customer.user_login || ''} ${customer.login || ''}`.toLowerCase().includes(search)) found.push(customer);
      if (found.length===6) break;
    }
    return found;
  }, [customers,customerSearch]);
  effectCallbacks.current = { checkOfflineQueue, handleSelectStore, loadOfflineCaches, recoverPaidSale, triggerOfflineSync, checkServerConnection, fetchProducts, fetchCustomers, fetchUsersAsCustomers, fetchPickupOrders, fetchStores, syncOfflinePickupActions };
  if (isChecking || !currentUser) return <div className="min-h-screen bg-black flex flex-col items-center justify-center p-4"><div className="text-center space-y-2"><h1 className="text-white font-black text-xl tracking-wider">BDM POS</h1><div className="text-red-600 font-bold text-xs uppercase tracking-widest animate-pulse">Sessie controleren...</div><button type="button" onClick={() => window.location.assign('/api/recover')} className="text-white underline text-xs">Problemen met laden? Herstel de POS</button></div></div>;
  const paymentMethods = selectedStore?.payment_methods || { sumup: true, manual_pin: true, cash: true };
  const saleReviewBlocked = isSaleReviewBlocked({
    cartCount: cart.length,
    customerSelected: Boolean(selectedCustomer),
    paymentInProgress: loading || checkoutInFlight.current,
    receiptPrinting,
    pickupInProgress: pickupPaymentsInFlight > 0,
    openPopups: [
      showPaymentModal, showManualPinConfirm, pickupCheckout,
      selectedProductForVariations, openAmountProduct, showCustomModal,
      showStoreModal, stockWarningModal.show,
      completedOrderForReceipt && ['cash','sumup'].includes(completedOrderForReceipt.paymentDetails?.method),
      checkoutStatus?.message, globalNoticeOpen
    ]
  });
  // Long-lived effects read current callbacks without restarting timers on every render.


  return (<div className="min-h-screen bg-gray-100 flex flex-col relative"><header className="bg-black text-white p-3 sm:p-4 flex flex-col md:flex-row justify-between items-center gap-3 shadow-md z-10"><div className="flex flex-wrap items-center gap-2 justify-center md:justify-start w-full md:w-auto"><span className="font-bold text-lg sm:text-xl tracking-wider">BDM POS</span><button onClick={() => setShowStoreModal(true)} className="text-xs bg-red-600 hover:bg-red-700 text-white px-2.5 py-1 rounded font-bold uppercase flex items-center space-x-1 shadow-sm transition"><span>📍</span><span className="truncate max-w-[120px] sm:max-w-none">{storeDisplayName}</span></button>{currentUser && <span className="text-[11px] sm:text-xs bg-gray-800 text-gray-300 px-2 py-1 rounded">{currentUser.username} ({currentUser.role})</span>}<ConnectionStatus dark />{pendingSyncCount > 0 && <button onClick={() => triggerOfflineSync(true)} title={serverOnline ? "Wacht op bevestiging van WooCommerce. Klik om de wachtrij te synchroniseren." : "Lokaal opgeslagen. Wordt gesynchroniseerd zodra de verbinding terugkeert."} className={`text-[10px] ${serverOnline ? "bg-blue-600 hover:bg-blue-500 text-white" : "bg-yellow-500 hover:bg-yellow-400 text-black"} font-extrabold px-2.5 py-1 rounded-full transition flex items-center space-x-1 shadow cursor-pointer`}><span>{serverOnline ? "⏳" : "⚠️"} {pendingSyncCount} {serverOnline ? "In verwerking" : "Offline"}</span></button>}</div><div className="flex flex-wrap items-center gap-2 justify-center md:justify-end w-full md:w-auto"><button onClick={() => setActiveTab('pos')} className={`px-3 py-1.5 rounded text-xs font-bold transition ${activeTab === 'pos' ? 'bg-red-600 text-white' : 'bg-gray-800 text-gray-300 hover:bg-gray-700'}`}>🛒 Kassa</button><button onClick={() => { setActiveTab('pickup'); fetchPickupOrders(); }} className={`px-3 py-1.5 rounded text-xs font-bold transition flex items-center space-x-1 ${activeTab === 'pickup' ? 'bg-red-600 text-white' : 'bg-gray-800 text-gray-300 hover:bg-gray-700'}`}>📦 Afhaalbalie {filteredPickupOrders.length > 0 && <span className="bg-white text-black px-1.5 py-0.2 rounded-full text-[10px] font-bold">{filteredPickupOrders.length}</span>}</button><button onClick={handleSyncData} disabled={isSyncing} className="bg-gray-800 hover:bg-gray-700 text-white px-3 py-1.5 rounded text-xs font-semibold transition">{isSyncing ? '⏳ Syncing...' : '🔄 Sync'}</button>{canManagePaidSales(currentUser) && <Link href="/admin"><button className="bg-gray-800 hover:bg-gray-700 text-white px-3 py-1.5 rounded text-xs font-semibold transition">⚙️ Admin</button></Link>}<button onClick={handleLogout} className="bg-red-700 hover:bg-red-800 text-white px-3 py-1.5 rounded text-xs font-semibold transition">🚪 Loguit</button></div></header>{reviewOrders !== null && <PaidSaleAlert orders={reviewOrders} user={currentUser} blocked={saleReviewBlocked} />}<PosToast notice={checkoutStatus} onDismiss={dismissNotice} />{activeTab === 'pickup' ? (<div className="flex-1 p-3 sm:p-6 max-w-6xl mx-auto w-full"><div className="bg-white rounded-lg shadow p-4 sm:p-6 space-y-4"><div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 pb-4 border-b"><div><h2 className="text-base sm:text-lg font-bold">📦 Lokale Afhaalbestellingen</h2><p className="text-xs text-gray-500">Overzicht gekoppeld aan: <span className="font-bold text-red-600">{storeDisplayName}</span></p></div><button onClick={fetchPickupOrders} disabled={loadingPickup} className="bg-black hover:bg-gray-800 text-white text-xs font-bold px-4 py-2 rounded transition w-full sm:w-auto">{loadingPickup ? '⏳ Laden...' : '🔄 Verversen'}</button></div><div className="overflow-x-auto -mx-4 sm:mx-0"><table className="w-full text-left text-xs divide-y min-w-[600px]"><thead><tr className="bg-gray-50"><th className="p-3">Order ID</th><th className="p-3">Klant</th><th className="p-3">Afhaallocatie</th><th className="p-3">Artikelen</th><th className="p-3">Totaal</th><th className="p-3 text-right">Actie</th></tr></thead><tbody className="divide-y">{filteredPickupOrders.length === 0 ? <tr><td colSpan="6" className="p-8 text-center text-gray-400">{loadingPickup ? 'Bestellingen ophalen...' : 'Geen openstaande afhaalbestellingen voor deze locatie.'}</td></tr> : filteredPickupOrders.map(order => { const shipping = order.shipping_lines?.[0]; const location = shipping?.meta_data?.find(m => m.key === 'Pickup Location' || m.key === 'location')?.value || shipping?.method_title || 'Lokale Afhaling'; return <tr key={order.id} className="hover:bg-gray-50"><td className="p-3 font-bold">#{order.number || order.id}</td><td className="p-3 font-medium">{order.billing?.first_name} {order.billing?.last_name}<div className="text-[10px] text-gray-400">{order.billing?.email}</div></td><td className="p-3 text-gray-700 font-semibold">📍 {location}</td><td className="p-3 text-gray-600 max-w-xs truncate">{order.line_items?.map(item => `${item.quantity}x ${item.name}`).join(', ')}</td><td className="p-3 font-bold text-red-600">€{parseFloat(order.total || 0).toFixed(2)}</td><td className="p-3 text-right"><button onClick={() => setPickupCheckout(order)} className="bg-green-600 hover:bg-green-700 text-white font-bold px-3 py-2 rounded text-xs uppercase shadow-sm">Afrekenen</button></td></tr>; })}</tbody></table></div></div></div>) : (<div className="flex-1 flex flex-col lg:flex-row p-3 sm:p-4 gap-4 overflow-hidden"><div className="w-full lg:w-3/5 flex flex-col bg-white rounded-lg shadow p-3 sm:p-4"><div className="flex space-x-2 mb-3"><input type="text" placeholder="Zoek producten op naam..." value={searchQuery} onChange={e => setSearchQuery(e.target.value)} className="flex-1 p-2.5 sm:p-2 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-black text-sm"/><button onClick={() => setShowCustomModal(true)} className="bg-black hover:bg-gray-800 text-white font-bold px-3 py-2 rounded text-xs whitespace-nowrap transition">+ Custom</button></div><div className="flex space-x-2 overflow-x-auto pb-3 mb-3 border-b no-scrollbar"><button onClick={() => setSelectedCategory('ALL')} className={`px-3 sm:px-4 py-2 rounded text-xs font-bold whitespace-nowrap transition ${selectedCategory === 'ALL' ? 'bg-black text-white' : 'bg-gray-100 text-gray-800 hover:bg-gray-200'}`}>📦 Alles ({activeProducts.length})</button>{categoriesList.map(cat => <button key={cat.id} onClick={() => setSelectedCategory(cat.id)} className={`px-3 sm:px-4 py-2 rounded text-xs font-bold whitespace-nowrap transition ${selectedCategory === cat.id ? 'bg-red-600 text-white' : 'bg-gray-100 text-gray-800 hover:bg-gray-200'}`}>{cat.name} ({cat.count})</button>)}</div><div className="flex-1 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3 max-h-[calc(100vh-280px)]">{filteredProducts.map(product => { const imageUrl = product.images?.length ? product.images[0].src : null; const vars = Array.isArray(product.variations_data) && product.variations_data.length ? product.variations_data : (Array.isArray(product.variations) && typeof product.variations[0] === 'object' ? product.variations : []); const zero = parseFloat(product.price || 0) === 0; const stock = product.stock_quantity; return <div key={product.id} onClick={() => handleProductClick(product)} className="bg-gray-50 border border-gray-200 rounded-lg p-2 flex flex-col justify-between cursor-pointer hover:border-black transition shadow-sm hover:shadow relative z-0"><div><div className="w-full aspect-square bg-gray-200 rounded mb-2 overflow-hidden flex items-center justify-center relative">{imageUrl ? <img src={imageUrl} alt={product.name} loading="lazy" decoding="async" className="w-full h-full object-cover" /> : <span className="text-gray-400 text-xs font-bold">GEEN FOTO</span>}{vars.length > 0 && <span className="absolute top-2 right-2 bg-black text-white text-[9px] font-bold px-1.5 py-0.5 rounded uppercase z-1 shadow">Variaties</span>}{stock !== null && <span key={`${product.id}-${stock}`} className={`absolute bottom-1 right-1 text-[10px] px-1.5 py-0.5 rounded font-bold ${stock <= 0 ? 'bg-red-600 text-white' : 'bg-black text-white'} animate-[pulse_1s_ease-in-out_3] motion-reduce:animate-none`}>{stock}</span>}</div><h3 className="font-semibold text-xs line-clamp-2">{product.name}</h3></div><div className="mt-2 flex justify-between items-center"><span className="text-[10px] text-gray-500 font-bold uppercase truncate max-w-[70px]">{categoryLabels.get(product.id)}</span><span className="font-bold text-xs sm:text-sm text-red-600">{zero ? 'Open' : `€${parseFloat(product.price || 0).toFixed(2)}`}</span></div></div>; })}</div></div><div className="w-full lg:w-2/5 flex flex-col bg-white rounded-lg shadow p-3 sm:p-4 justify-between"><div><h2 className="text-base sm:text-lg font-bold mb-3 border-b pb-2">Huidige Bestelling</h2><div className="mb-3 bg-gray-50 p-2 rounded border"><label className="text-xs font-bold text-gray-600 block mb-1">Gekoppelde Klant:</label>{selectedCustomer ? <div className="flex justify-between items-center text-sm"><div><span className="font-semibold text-black block">{selectedCustomer.first_name} {selectedCustomer.last_name || ''}</span><span className="text-[11px] text-gray-500 block">{selectedCustomer.email}</span></div><button onClick={() => { setSelectedCustomer(null); setPointsToRedeem(0); setRedeemedDiscount(0); }} className="text-red-500 text-xs underline">Ontkoppel</button></div> : <div><input type="text" placeholder="Zoek klant of medewerker..." value={customerSearch} onChange={e => setCustomerSearch(e.target.value)} className="w-full p-1.5 text-xs border rounded mb-1" />{customerSearch && <div className="max-h-28 overflow-y-auto bg-white border rounded">{filteredCustomers.slice(0, 6).map(customer => <div key={customer.id} onClick={() => { setSelectedCustomer(customer); setCustomerSearch(''); }} className="p-1.5 text-xs hover:bg-gray-100 cursor-pointer border-b last:border-b-0"><div className="font-bold">{customer.first_name} {customer.last_name || ''}</div><div className="text-[10px] text-gray-500">{customer.email}{(customer.username || customer.user_login) && ` · @${customer.username || customer.user_login}`}</div></div>)}</div>}</div>}</div><div className="overflow-y-auto max-h-36 sm:max-h-44 mb-3 divide-y">{!cart.length ? <p className="text-gray-400 text-sm text-center py-4">Geen artikelen in winkelmand</p> : cart.map(item => <div key={item.id} className="py-2 flex justify-between items-center text-xs sm:text-sm"><div className="pr-2"><div className="font-medium">{item.name}</div><div className="text-[11px] text-gray-500">€{parseFloat(item.price).toFixed(2)} x {item.quantity}</div></div><div className="flex items-center space-x-1.5 shrink-0"><button onClick={() => updateQuantity(item.id, -1)} className="w-6 h-6 bg-gray-200 rounded font-bold flex items-center justify-center">-</button><span className="w-5 text-center">{item.quantity}</span><button onClick={() => updateQuantity(item.id, 1)} className="w-6 h-6 bg-gray-200 rounded font-bold flex items-center justify-center">+</button></div></div>)}</div><div className="border-t pt-2 space-y-2 text-xs"><div className="flex justify-between items-center"><span className="font-semibold">Korting / Voucher:</span><select value={discountType} onChange={e => setDiscountType(e.target.value)} className="border p-1 rounded text-xs"><option value="none">Geen</option><option value="percentage">Percentage (%)</option><option value="fixed">Vast Bedrag (€)</option></select></div>{discountType !== 'none' && <input type="number" placeholder={discountType === 'percentage' ? 'Voer % in' : 'Voer bedrag in'} value={discountValue} onChange={e => setDiscountValue(e.target.value)} className="w-full p-1.5 border rounded text-xs" />}<div className="bg-gray-50 p-2 rounded border"><span className="font-semibold block mb-1">Punten Inwisselen (100 pnt = €5):</span><div className="flex space-x-2"><input type="number" min="0" placeholder="Punten" value={pointsToRedeem} onChange={e => setPointsToRedeem(e.target.value)} className="flex-1 p-1.5 border rounded text-xs" /><button onClick={handleRedeemPoints} className="bg-black text-white px-3 py-1.5 rounded text-xs font-semibold">Wissel</button></div></div></div></div><div className="border-t pt-3 mt-2"><div className="flex justify-between text-xs sm:text-sm mb-1"><span>Subtotaal:</span><span>€{subtotal.toFixed(2)}</span></div>{totalDiscount > 0 && <div className="flex justify-between text-xs sm:text-sm text-red-600 mb-1"><span>Korting:</span><span>-€{totalDiscount.toFixed(2)}</span></div>}<div className="flex justify-between text-base sm:text-lg font-bold mb-3"><span>Totaal:</span><span>€{finalTotal.toFixed(2)}</span></div>{selectedCustomer && <div className="text-[11px] text-green-600 mb-2 font-medium">✨ Deze bestelling levert {(Math.floor(finalTotal) + (Math.round((finalTotal - Math.floor(finalTotal)) * 100) >= 51 ? 1 : 0))} punten op voor {selectedCustomer.first_name || selectedCustomer.username}.</div>}<button onClick={handleOpenPaymentModal} disabled={loading || !cart.length} className="w-full bg-red-600 hover:bg-red-700 disabled:bg-gray-300 text-white font-bold py-3 rounded transition text-xs sm:text-sm uppercase tracking-wider">{loading ? '⏳ Bezig met afrekenen...' : `Afrekenen (€${finalTotal.toFixed(2)})`}</button></div></div></div>)}
  {openAmountProduct && <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50"><div className="bg-white rounded-lg shadow-xl max-w-sm w-full p-6"><h3 className="text-base sm:text-lg font-bold mb-2">Invoeren Open Bedrag</h3><p className="text-xs text-gray-600 mb-4">{openAmountProduct.name}</p><label className="text-xs font-bold text-gray-600 block mb-1">Prijs (€):</label><input type="number" step="0.01" placeholder="0.00" value={customPriceInput} onChange={e => setCustomPriceInput(e.target.value)} className="w-full p-3 border-2 border-black rounded text-xl font-bold mb-4" autoFocus /><div className="flex space-x-2"><button onClick={() => setOpenAmountProduct(null)} className="w-1/2 bg-gray-200 text-black font-bold py-2.5 rounded text-xs">Annuleren</button><button onClick={handleConfirmOpenAmount} className="w-1/2 bg-red-600 text-white font-bold py-2.5 rounded text-xs">Toevoegen</button></div></div></div>}
  {showCustomModal && <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50"><div className="bg-white rounded-lg shadow-xl max-w-sm w-full p-6"><h3 className="text-base sm:text-lg font-bold mb-4">Custom Artikel Toevoegen</h3><div className="space-y-3 mb-4"><input type="text" placeholder="Artikelnaam" value={customItem.name} onChange={e => setCustomItem({ ...customItem, name: e.target.value })} className="w-full p-2.5 border rounded text-sm" autoFocus /><input type="number" step="0.01" placeholder="Bedrag (€)" value={customItem.price} onChange={e => setCustomItem({ ...customItem, price: e.target.value })} className="w-full p-2.5 border rounded text-sm" /></div><div className="flex space-x-2"><button onClick={() => setShowCustomModal(false)} className="w-1/2 bg-gray-200 py-2.5 rounded text-xs font-bold">Annuleren</button><button onClick={handleAddCustomItem} className="w-1/2 bg-red-600 text-white py-2.5 rounded text-xs font-bold">Toevoegen</button></div></div></div>}
  {selectedProductForVariations && <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50"><div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6"><h3 className="text-base sm:text-lg font-bold mb-1">Kies Variatie</h3><p className="text-xs text-gray-600 mb-4">{selectedProductForVariations.name}</p><div className="space-y-2 max-h-60 overflow-y-auto mb-4">{(selectedProductForVariations.variations_data || []).map(variation => { const attr = formatAttributes(variation.attributes) || `Variatie #${variation.id}`; return <button key={variation.id} onClick={() => handleSelectVariation(variation)} className="w-full text-left p-3 border rounded hover:border-black flex justify-between items-center bg-gray-50 font-semibold text-xs"><div><div>{attr}</div><div className="text-[10px] text-gray-500">Voorraad: {variation.stock_quantity ?? 'N.v.t.'}</div></div><span className="text-red-600 font-bold">€{parseFloat(variation.price || selectedProductForVariations.price || 0).toFixed(2)}</span></button>; })}</div><button onClick={() => setSelectedProductForVariations(null)} className="w-full bg-gray-200 text-black font-bold py-2.5 rounded text-xs">Sluiten</button></div></div>}
  {stockWarningModal.show && <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-[60]"><div className="bg-white rounded-lg shadow-2xl max-w-sm w-full p-6 space-y-4 text-center"><PosNotice type="warning" title="Voorraadwaarschuwing">Weet je zeker dat je dit product wilt toevoegen?</PosNotice><div className="flex space-x-2 pt-2"><button onClick={() => setStockWarningModal({ show: false, product: null, variation: null, price: 0, cartItemId: null, quantityDelta: 1 })} className="w-1/2 bg-gray-200 text-black font-bold py-2.5 rounded text-xs">Nee</button><button onClick={handleConfirmStockWarning} className="w-1/2 bg-yellow-500 hover:bg-yellow-400 text-black font-bold py-2.5 rounded text-xs">Ja, Toevoegen</button></div></div></div>}
  {showStoreModal && <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50"><div className="bg-white rounded-lg p-6 max-w-md w-full space-y-4 shadow-2xl"><h3 className="text-base sm:text-lg font-bold">📍 Koppel Kassasysteem aan Filiaal</h3><div className="space-y-2 max-h-60 overflow-y-auto">{allStores.map(store => <button key={store.id || store.store_id} onClick={() => handleSelectStore(store)} className="w-full p-3 border rounded text-left hover:bg-gray-100 transition flex justify-between items-center"><div><div className="font-bold text-sm">{store.store_name || store.name}</div></div></button>)}</div></div></div>}
  {showPaymentModal && <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50"><div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6"><h3 className="text-base sm:text-lg font-bold mb-4 border-b pb-2">Kies Betaalmethode</h3><div className="grid grid-cols-3 gap-2 mb-4">{paymentMethods.sumup !== false && <button onClick={() => selectPaymentMethod('sumup')} className={`p-3 text-xs font-bold border rounded ${selectedPaymentMethod === 'sumup' ? 'bg-black text-white' : 'bg-gray-100'}`}>💳 SumUp</button>}{paymentMethods.manual_pin !== false && <button onClick={() => selectPaymentMethod('manual_pin')} className={`p-3 text-xs font-bold border rounded ${selectedPaymentMethod === 'manual_pin' ? 'bg-black text-white' : 'bg-gray-100'}`}>📌 Pin</button>}{paymentMethods.cash !== false && <button onClick={() => selectPaymentMethod('cash')} className={`p-3 text-xs font-bold border rounded ${selectedPaymentMethod === 'cash' ? 'bg-black text-white' : 'bg-gray-100'}`}>💵 Contant</button>}</div>{selectedPaymentMethod === 'sumup' && finalTotal < 1 && <PosNotice type="warning" className="mb-4">SumUp-betalingen moeten minimaal €1,00 zijn.</PosNotice>}{selectedPaymentMethod === 'cash' && <div className="bg-gray-50 p-4 rounded border mb-4 space-y-3"><input type="number" step="0.01" value={cashGiven} onChange={e => setCashGiven(e.target.value)} className="w-full p-2.5 border rounded font-bold text-lg" placeholder="Ontvangen bedrag"/><div className="bg-black text-white p-2.5 rounded flex justify-between"><span>Wisselgeld:</span><span className="text-green-400 font-bold">€{changeDue.toFixed(2)}</span></div></div>}<div className="flex space-x-2"><button onClick={() => setShowPaymentModal(false)} className="w-1/3 bg-gray-200 py-3 rounded text-xs font-bold">Annuleren</button><button onClick={handleInitiatePayment} className="w-2/3 bg-red-600 text-white py-3 rounded text-xs font-bold">Bevestigen (€{finalTotal.toFixed(2)})</button></div></div></div>}
  {completedOrderForReceipt && (completedOrderForReceipt.paymentDetails?.method === 'cash' || completedOrderForReceipt.paymentDetails?.method === 'sumup') && <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[80]"><div className="bg-white rounded-lg shadow-xl max-w-sm w-full p-6 text-center"><div className="text-4xl mb-3">🧾</div><h3 className="text-lg font-bold mb-2">Bon afdrukken?</h3><p className="text-sm text-gray-600 mb-5">Wil je een bon afdrukken voor deze bestelling?</p><div className="flex space-x-2"><button onClick={() => handleReceiptChoice(false)} className="w-1/2 bg-gray-200 py-3 rounded text-sm font-bold">Geen bon</button><button onClick={() => handleReceiptChoice(true)} className="w-1/2 bg-black text-white py-3 rounded text-sm font-bold">🖨️ Bon printen</button></div></div></div>}
  {pickupCheckout && <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[80]"><div className="bg-white rounded-lg shadow-xl max-w-sm w-full p-6 text-center"><h3 className="text-lg font-bold mb-2">Afhaalbestelling #{pickupCheckout.id} afrekenen</h3><p className="text-3xl font-black mb-4">€{parseFloat(pickupCheckout.total || 0).toFixed(2)}</p><div className="flex space-x-2"><button onClick={() => handleMarkAsPickedUp(pickupCheckout.id, 'cash')} className="w-1/2 bg-green-600 text-white font-bold py-3 rounded text-xs">Contant</button><button onClick={() => handleMarkAsPickedUp(pickupCheckout.id, 'manual_pin')} className="w-1/2 bg-black text-white font-bold py-3 rounded text-xs">Pin</button></div><button onClick={() => setPickupCheckout(null)} className="mt-3 w-full bg-gray-200 py-2 rounded text-xs font-bold">Annuleren</button></div></div>}
  {loading && <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-[90]" role="status"><div className="bg-white rounded-lg p-5 text-center font-bold">Betaling bevestigen en lokaal opslaan…</div></div>}
  {showManualPinConfirm && <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[70]"><div className="bg-white rounded-lg shadow-xl max-w-sm w-full p-6 text-center"><div className="text-4xl mb-3">📌</div><h3 className="text-lg font-bold mb-2">Handmatige PIN-betaling</h3><div className="bg-gray-100 border-2 border-black rounded-xl p-4 mb-4 shadow-sm"><div className="text-xs font-extrabold uppercase tracking-widest text-gray-500 mb-1">TE BETALEN</div><div className="text-5xl font-black tracking-tight text-black leading-none">€{finalTotal.toFixed(2)}</div></div><p className="text-xs text-gray-600 mb-5">Bevestig dat dit bedrag op de PIN-terminal succesvol is betaald.</p><div className="flex space-x-2"><button onClick={() => setShowManualPinConfirm(false)} className="w-1/2 bg-gray-200 py-3 rounded text-xs font-bold">Annuleren</button><button onClick={() => executeCheckout()} className="w-1/2 bg-green-600 text-white font-bold py-3 rounded text-xs">✓ Betaald</button></div></div></div>}
    </div>);
}
