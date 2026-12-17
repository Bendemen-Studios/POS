import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import React from 'react';
import OrderCorrection from '../components/OrderCorrection';
import PaidSaleRecovery from '../components/PaidSaleRecovery';
import { getPosPurchaseReference, isPosPurchase } from '../lib/pos-purchase-reference.mjs';

function CoreDiagnosticsPanel() {
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const runTest = async () => {
    setBusy(true); setResult(null);
    try {
      const response = await fetch('/api/core/diagnostics', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: '{}', cache: 'no-store' });
      const responseText = await response.text();
      let payload;
      try {
        payload = JSON.parse(responseText);
      } catch (_) {
        const contentType = response.headers.get('content-type') || 'onbekend content-type';
        const preview = responseText.replace(/<[^>]*>/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, 180);
        throw new Error(`Diagnostiek-API gaf geen JSON terug (HTTP ${response.status}, ${contentType}). ${preview || 'Lege serverrespons'}`);
      }
      if (!response.ok && !payload.error) payload.error = 'Diagnostiek mislukt (HTTP ' + response.status + ').';
      setResult(payload);
    } catch (error) { setResult({ success: false, error: error.message || 'Test kon niet worden uitgevoerd.' }); }
    finally { setBusy(false); }
  };
  return <div className="bg-white rounded-lg shadow p-4 sm:p-6 space-y-4">
    <div><h2 className="font-bold text-lg">BDM POS Core verbindingstest</h2><p className="text-sm text-gray-600">Veilige controle zonder opdrachten uit de wachtrij op te halen of gegevens te wijzigen.</p></div>
    <button onClick={runTest} disabled={busy} className="bg-red-600 disabled:opacity-50 text-white font-bold px-4 py-2 rounded text-sm">{busy ? 'TESTEN...' : 'START CORE-VERBINDINGSTEST'}</button>
    {result && <div className="space-y-2">
      {(result.checks || []).map((row, index) => <div key={index} className="border rounded p-3 flex flex-col gap-1">
        <span className="font-semibold text-sm">{row.label}</span><span className={row.ok === null ? 'text-gray-600 text-sm font-bold' : row.ok ? 'text-green-700 text-sm font-bold' : 'text-red-700 text-sm font-bold'}>{row.status}</span>
        {row.detail && <span className="text-xs text-gray-500">{row.detail}</span>}
      </div>)}
      {result.error && <p className="text-red-700 text-sm">{result.error}</p>}
      <p className="text-xs text-gray-500">Getest op: {result.checkedAt || '—'}</p>
    </div>}
  </div>;
}

export default function AdminDashboard() {
  const router = useRouter();
  const effectCallbacks = useRef({});
  const [currentUser, setCurrentUser] = useState(null);

  const [activeTab, setActiveTab] = useState(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('admin_active_tab') || 'users';
    }
    return 'users';
  });

  useEffect(() => {
    if (router.isReady && router.query.tab === 'paid-sales') setActiveTab('paid-sales');
  }, [router.isReady, router.query.tab]);

  const [users, setUsers] = useState(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('admin_cached_users');
      return saved ? JSON.parse(saved) : [];
    }
    return [];
  });

  const [stores, setStores] = useState(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('admin_cached_stores');
      return saved ? JSON.parse(saved) : [];
    }
    return [];
  });

  const [orders, setOrders] = useState([]);
  const orderPageCache = useRef(new Map());
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersError, setOrdersError] = useState('');
  const [orderTotal, setOrderTotal] = useState(null);
  const [orderSync, setOrderSync] = useState(null);
  const [orderTotalPages, setOrderTotalPages] = useState(1);
  const orderRequest = useRef(0);
  const [correctingOrderId, setCorrectingOrderId] = useState(null);

  const [loading, setLoading] = useState(false);

  const [excludedProducts, setExcludedProducts] = useState([]);
  const [excludedCategories, setExcludedCategories] = useState([]);
  const [categoryRules, setCategoryRules] = useState({});
  const [selectedCatalogStoreId, setSelectedCatalogStoreId] = useState(() => {
    if (typeof window !== 'undefined') return localStorage.getItem('admin_catalog_store_id') || '';
    return '';
  });
  const [exclusionSearch, setExclusionSearch] = useState('');
  const [exclusionsSaving, setExclusionsSaving] = useState(false);

  const [products, setProducts] = useState(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('admin_products');
      return saved ? JSON.parse(saved) : [];
    }
    return [];
  });
  const [allCatalogProducts, setAllCatalogProducts] = useState(() => {
    if (typeof window !== 'undefined') {
      try { return JSON.parse(localStorage.getItem('admin_all_catalog_products') || '[]'); } catch (_) {}
    }
    return [];
  });
  const [catalogCategories, setCatalogCategories] = useState(() => {
    if (typeof window !== 'undefined') {
      try { return JSON.parse(localStorage.getItem('admin_catalog_categories') || '[]'); } catch (_) {}
    }
    return [];
  });

  const [sumUpReaders, setSumUpReaders] = useState([]);
  const [pairingCode, setPairingCode] = useState('');
  const [terminalName, setTerminalName] = useState('');
  const [sumUpStatusMsg, setSumUpStatusMsg] = useState('');
  const [selectedStoreForReader, setSelectedStoreForReader] = useState({});

  const [newUser, setNewUser] = useState({ username: '', password: '', role: 'cashier', store_id: '', email: '' });
  
  // Standaard betaalmethodes ingesteld op true voor nieuwe filialen
  const [newStore, setNewStore] = useState({ 
    store_name: '', 
    address: '', 
    kvk: '', 
    btw: '', 
    pickup_id: '',
    payment_methods: { sumup: true, manual_pin: true, cash: true }
  });

  const [editingUser, setEditingUser] = useState(null);
  const [editingStore, setEditingStore] = useState(null);

  const [currentPage, setCurrentPage] = useState(1);
  const [orderSource, setOrderSource] = useState('pos');
  const orderInFlight = useRef(false);
  const ordersPerPage = 10;

  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('admin_active_tab', activeTab);
    }
    if (activeTab === 'sumup') {
      fetchSumUpReaders();
    }
  }, [activeTab]);

  useEffect(() => {
    if (!selectedCatalogStoreId && stores.length > 0) {
      const firstStoreId = String(stores[0].id || stores[0].store_id || '');
      if (firstStoreId) {
        setSelectedCatalogStoreId(firstStoreId);
        if (typeof window !== 'undefined') localStorage.setItem('admin_catalog_store_id', firstStoreId);
      }
    }
  }, [stores, selectedCatalogStoreId]);

  useEffect(() => {
    if (typeof window !== 'undefined' && products.length > 0) {
      localStorage.setItem('admin_products', JSON.stringify(products));
    }
  }, [products]);

  useEffect(() => {
    if (typeof window !== 'undefined' && users.length > 0) {
      localStorage.setItem('admin_cached_users', JSON.stringify(users));
    }
  }, [users]);

  useEffect(() => {
    if (typeof window !== 'undefined' && stores.length > 0) {
      localStorage.setItem('admin_cached_stores', JSON.stringify(stores));
    }
  }, [stores]);

  useEffect(() => { localStorage.removeItem('admin_cached_orders'); }, []);

  const formatAttributes = (attributes) => {
    if (!attributes || !Array.isArray(attributes) || attributes.length === 0) return '';
    return attributes
      .map((a) => {
        const key = a.name || a.slug || 'Optie';
        const val = a.option || 'Standaard';
        return `${key}: ${val}`;
      })
      .join(' | ');
  };

  useEffect(() => {
    const userStr = localStorage.getItem('pos_user');
    if (!userStr) {
      router.replace('/login');
      return;
    }
    try {
      const parsed = JSON.parse(userStr);
      if (!['admin', 'super_admin', 'administrator'].includes(String(parsed.role || '').toLowerCase())) {
        alert('Geen toegang tot het admin-gedeelte.');
        router.replace('/');
        return;
      }
      setCurrentUser(parsed);
    } catch (e) {
      router.replace('/login');
      return;
    }

    effectCallbacks.current.fetchAllData?.();
  }, [router]);

  const fetchCatalogExclusions = async (storeId = selectedCatalogStoreId) => {
    if (!storeId) return;
    try {
      const res = await fetch('/api/admin/product-exclusions?store_id=' + encodeURIComponent(storeId));
      const data = await res.json();
      if (data.success) {
        setExcludedProducts(data.excludedProducts || []);
        setExcludedCategories(data.excludedCategories || []);
        const rules = { ...(data.categoryRules || {}) };
        for (const id of data.excludedCategories || []) if (!rules[String(id)]) rules[String(id)] = { excluded: true, priority: 0 };
        setCategoryRules(rules);
      }
    } catch (err) { console.error('Uitsluitingen ophalen mislukt:', err); }
  };

  const saveCatalogExclusions = async () => {
    setExclusionsSaving(true);
    try {
      const res = await fetch('/api/admin/product-exclusions', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storeId: selectedCatalogStoreId, excludedProducts, excludedCategories, categoryRules })
      });
      const responseText = await res.text();
      let data;
      try {
        data = JSON.parse(responseText);
      } catch (_) {
        throw new Error(`Opslaan mislukt: server gaf geen JSON terug (HTTP ${res.status}). Controleer de server/API-respons.`);
      }
      if (!res.ok || !data.success) throw new Error(data.error || 'Opslaan mislukt');

      // Apply the saved rules to the currently cached catalog. Do not call the
      // live Core catalog here: the durable exclusion save must succeed even
      // while the reverse worker is delayed or unavailable.
      const sourceProducts = Array.isArray(allCatalogProducts) && allCatalogProducts.length ? allCatalogProducts : products;
      const parentById = new Map((catalogCategories || []).map(category => [String(category.id), String(category.parent || '0')]));
      const excludedIds = new Set((excludedProducts || []).map(Number));
      const visibleProducts = sourceProducts.filter(product => {
        if (excludedIds.has(Number(product.id))) return false;
        const assigned = new Set((Array.isArray(product.categories) ? product.categories : [])
          .map(category => String(category?.id ?? category)).filter(Boolean));
        if (!assigned.size && product.primary_category_id) assigned.add(String(product.primary_category_id));
        for (const categoryId of assigned) {
          if (categoryRules?.[categoryId]?.excluded === true && (parentById.get(categoryId) || '0') !== '0') return false;
          let parentId = parentById.get(categoryId) || '0';
          const visited = new Set([categoryId]);
          while (parentId && parentId !== '0' && !visited.has(parentId)) {
            if (categoryRules?.[parentId]?.excluded === true) return false;
            visited.add(parentId);
            parentId = parentById.get(parentId) || '0';
          }
        }
        let winner = null;
        for (const categoryId of assigned) {
          const rule = categoryRules?.[categoryId];
          if (!rule || typeof rule !== 'object' || typeof rule.excluded !== 'boolean') continue;
          const candidate = { excluded: rule.excluded, priority: Number(rule.priority) || 0 };
          if (!winner || candidate.priority > winner.priority ||
              (candidate.priority === winner.priority && candidate.excluded && !winner.excluded)) winner = candidate;
        }
        return winner ? !winner.excluded : true;
      });
      setProducts(visibleProducts);
      localStorage.setItem('admin_products', JSON.stringify(visibleProducts));
      localStorage.setItem('admin_all_catalog_products', JSON.stringify(sourceProducts));
      localStorage.setItem('admin_catalog_categories', JSON.stringify(catalogCategories || []));
      localStorage.setItem('pos_cached_products_' + selectedCatalogStoreId, JSON.stringify(visibleProducts));
      localStorage.setItem('pos_cached_products_updated_at_' + selectedCatalogStoreId, String(Date.now()));
      localStorage.setItem('pos_category_rules_' + selectedCatalogStoreId, JSON.stringify(categoryRules || {}));
      window.dispatchEvent(new CustomEvent('pos:inventory-synced', { detail: { products: visibleProducts, storeId: selectedCatalogStoreId, exclusionsUpdated: true } }));
      window.dispatchEvent(new CustomEvent('pos:ajax-refresh', { detail: { exclusionsUpdated: true } }));
      alert('Uitsluitingen opgeslagen en toegepast op de huidige catalogus.');
    } catch (err) { alert(err.message || 'Opslaan mislukt'); }
    finally { setExclusionsSaving(false); }
  };

  const fetchAllData = async () => {
    setLoading(true);
    await Promise.all([
      fetchUsers(),
      fetchStores(),
      fetchSumUpReaders(),
      fetchCatalogExclusions()
    ]);
    
    const savedProducts = localStorage.getItem('admin_products');
    if (!savedProducts || JSON.parse(savedProducts).length === 0) {
      await fetchProductsSilently();
    }
    setLoading(false);
  };

  useEffect(() => {
    let stopped = false;
    const refreshInventory = async () => {
      if (stopped || typeof navigator !== 'undefined' && navigator.onLine === false) return;
      try {
        await effectCallbacks.current.fetchProductsSilently?.();
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('pos:ajax-refresh'));
        }
      } catch (_) {}
    };
    refreshInventory();
    const timer = setInterval(refreshInventory, 300000);
    const onInventorySync = (event) => {
      const synced = event?.detail?.products;
      if (String(event?.detail?.storeId || '') !== String(selectedCatalogStoreId || '')) return;
      if (Array.isArray(synced)) {
        setProducts(synced);
        localStorage.setItem('admin_products', JSON.stringify(synced));
      }
    };
    window.addEventListener('pos:inventory-synced', onInventorySync);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener('pos:inventory-synced', onInventorySync);
    };
  }, []);

  const fetchUsers = async () => {
    try {
      const res = await fetch('/api/admin/users');
      const data = await res.json();
      if (data.success && data.users) {
        setUsers(data.users);
        localStorage.setItem('admin_cached_users', JSON.stringify(data.users));
      }
    } catch (err) {
      console.error('Fout bij ophalen gebruikers:', err);
    }
  };

  const fetchStores = async () => {
    try {
      const res = await fetch('/api/admin/store');
      const data = await res.json();
      if (data.success) {
        const storeList = Array.isArray(data.stores) ? data.stores : (data.store ? [data.store] : []);
        // Parsing van payment_methods indien opgeslagen als JSON string
        const parsedStores = storeList.map(s => ({
          ...s,
          payment_methods: typeof s.payment_methods === 'string' ? JSON.parse(s.payment_methods) : (s.payment_methods || { sumup: true, manual_pin: true, cash: true })
        }));
        setStores(parsedStores);
        localStorage.setItem('admin_cached_stores', JSON.stringify(parsedStores));
      }
    } catch (err) {
      console.error('Fout bij ophalen winkels:', err);
    }
  };

  const fetchSumUpReaders = async () => {
    try {
      const res = await fetch('/api/sumup/proxy?action=readers');
      const data = await res.json();
      if (data.success) {
        setSumUpReaders(data.readers || []);
      }
    } catch (err) {
      console.error('Kan geen SumUp apparaten ophalen via proxy:', err);
    }
  };

  const fetchProductsSilently = async () => {
    try {
      const res = await fetch(`/api/woocommerce/products?include_excluded=1&store_id=${encodeURIComponent(selectedCatalogStoreId)}&_sync=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Product-sync mislukt');
      const visibleProducts = Array.isArray(data.products) ? data.products : [];
      const sourceProducts = Array.isArray(data.allProducts) ? data.allProducts : visibleProducts;
      setProducts(visibleProducts);
      setAllCatalogProducts(sourceProducts);
      setCatalogCategories(data.catalogCategories || []);
      localStorage.setItem('admin_products', JSON.stringify(visibleProducts));
      localStorage.setItem('admin_all_catalog_products', JSON.stringify(sourceProducts));
      localStorage.setItem('admin_catalog_categories', JSON.stringify(data.catalogCategories || []));
      localStorage.setItem('pos_cached_products_' + selectedCatalogStoreId, JSON.stringify(visibleProducts));
      localStorage.setItem('pos_cached_products_updated_at_' + selectedCatalogStoreId, String(Date.now()));
      localStorage.setItem('pos_category_rules_' + selectedCatalogStoreId, JSON.stringify(data.categoryRules || {}));
      window.dispatchEvent(new CustomEvent('pos:inventory-synced', { detail: { products: visibleProducts, storeId: selectedCatalogStoreId } }));
    } catch (err) {
      console.error('Fout bij ophalen producten:', err);
    }
  };

  useEffect(() => {
    if (selectedCatalogStoreId) effectCallbacks.current.fetchProductsSilently?.();
  }, [selectedCatalogStoreId]);

  // Keep effect callbacks current without recreating polling/listener effects on every render.
  effectCallbacks.current.fetchAllData = fetchAllData;
  effectCallbacks.current.fetchProductsSilently = fetchProductsSilently;

  const handleManualSyncProducts = async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/woocommerce/products?include_excluded=1&fresh=1&store_id=${encodeURIComponent(selectedCatalogStoreId)}&_sync=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !data.success || data.stale) throw new Error(data.error || 'Actuele WooCommerce-catalogus kon niet worden opgehaald.');
      const visibleProducts = Array.isArray(data.products) ? data.products : [];
      const sourceProducts = Array.isArray(data.allProducts) ? data.allProducts : visibleProducts;
      setProducts(visibleProducts);
      setAllCatalogProducts(sourceProducts);
      setCatalogCategories(data.catalogCategories || []);
      localStorage.setItem('admin_products', JSON.stringify(visibleProducts));
      localStorage.setItem('admin_all_catalog_products', JSON.stringify(sourceProducts));
      localStorage.setItem('admin_catalog_categories', JSON.stringify(data.catalogCategories || []));
      localStorage.setItem('pos_cached_products_' + selectedCatalogStoreId, JSON.stringify(visibleProducts));
      localStorage.setItem('pos_cached_products_updated_at_' + selectedCatalogStoreId, String(Date.now()));
      localStorage.setItem('pos_category_rules_' + selectedCatalogStoreId, JSON.stringify(data.categoryRules || {}));
      window.dispatchEvent(new CustomEvent('pos:inventory-synced', { detail: { products: visibleProducts, storeId: selectedCatalogStoreId, manual: true } }));
      window.dispatchEvent(new CustomEvent('pos:ajax-refresh', { detail: { manualProductSync: true, storeId: selectedCatalogStoreId } }));
      alert('Producten gesynchroniseerd. Voorraad en POS tonen nu alleen niet-uitgesloten artikelen.');
    } catch (err) {
      console.error('[ADMIN PRODUCT SYNC] Synchronisatie mislukt:', err);
      alert('Synchronisatie mislukt: ' + (err?.message || 'Onbekende fout. Bekijk de browserconsole en PM2-logs.'));
    } finally {
      setLoading(false);
    }
  };

  const fetchOrders = async (background = false, fresh = false) => {
    if (orderInFlight.current && !fresh) return null;
    const requestId = ++orderRequest.current;
    orderInFlight.current = true;
    if (background !== true) setOrdersLoading(true);
    try {
      const res = await fetch('/api/woocommerce/orders?overview=1&live=1&page=' + currentPage + '&source=' + orderSource + '&per_page=' + ordersPerPage + (fresh ? '&fresh=1' : '') + '&_refresh=' + Date.now(), { cache: 'no-store' });
      const responseText = await res.text();
      let data;
      try {
        data = JSON.parse(responseText);
      } catch (_) {
        throw new Error('Bestellingen-API gaf geen JSON terug (HTTP ' + res.status + ').');
      }
      if (!res.ok || !data.success || !Array.isArray(data.orders)) {
        throw new Error(data.error || 'Bestellingen konden niet worden opgehaald (HTTP ' + res.status + ').');
      }
      if (requestId !== orderRequest.current) return null;
      setOrderSync(data.sync_progress || null);
      if (data.loading) {
        setOrdersError('Bestellingen worden opgehaald via WordPress. Even geduld...');
        return null;
      }
      setOrdersError(data.stale ? 'Opgeslagen bestellingen worden op de achtergrond vernieuwd.' : '');
      setOrders(data.orders);
      setOrderTotal(data.total == null ? null : Number(data.total));
      setOrderTotalPages(Math.max(1, Number(data.total_pages) || 1));
      const key = orderSource + ':' + currentPage;
      orderPageCache.current.delete(key);
      orderPageCache.current.set(key, { orders: data.orders, total: data.total == null ? null : Number(data.total), pages: Math.max(1, Number(data.total_pages) || 1), at: Date.now() });
      if (orderPageCache.current.size > 30) orderPageCache.current.delete(orderPageCache.current.keys().next().value);
      return data.orders;
    } catch (err) {
      console.error('Fout bij ophalen bestellingen:', err);
      if (requestId === orderRequest.current) setOrdersError(err.message || 'Fout bij ophalen bestellingen.');
      return null;
    } finally {
      if (requestId === orderRequest.current) { setOrdersLoading(false); orderInFlight.current = false; }
    }
  };

  // Refresh when the orders tab is opened and keep it current while visible.
  useEffect(() => {
    if (activeTab !== 'orders') return;
    orderInFlight.current = false;
    const cached = orderPageCache.current.get(orderSource + ':' + currentPage);
    if (cached) {
      setOrders(cached.orders);
      setOrderTotal(cached.total);
      setOrderTotalPages(cached.pages);
      setOrdersError('');
      setOrdersLoading(false);
      orderInFlight.current = false;
    } else {
      setOrders([]);
      setOrderTotal(null);
      setOrderTotalPages(1);
    }
    if (!cached || Date.now() - cached.at >= 30000) fetchOrders();
    const refreshTimer = setInterval(() => { if (!orderInFlight.current && !document.hidden) fetchOrders(true); }, 10000);
    return () => { clearInterval(refreshTimer); orderRequest.current++; orderInFlight.current = false; };
  }, [activeTab, currentPage, orderSource]);

  const handleUpdateOrderStatus = async (id, newStatus) => {
    try {
      const res = await fetch('/api/woocommerce/orders', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, status: newStatus })
      });
      const data = await res.json();
      if (data.success) {
        orderPageCache.current.clear();
        alert('Status bijgewerkt!');
        fetchOrders();
      } else {
        alert('Fout bij updaten status.');
      }
    } catch (err) {
      alert('Fout bij updaten status.');
    }
  };

  const handleCreateUser = async (e) => {
    e.preventDefault();
    try {
      const payload = {
        ...newUser,
        store_id: newUser.store_id && newUser.store_id !== '' && newUser.store_id !== 'null' ? String(newUser.store_id) : null
      };
      const res = await fetch('/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.success) {
        alert('Medewerker succesvol aangemaakt!');
        setNewUser({ username: '', password: '', role: 'cashier', store_id: '', email: '' });
        fetchUsers();
      } else {
        alert('Fout: ' + (data.error || data.message));
      }
    } catch (err) {
      alert('Fout bij aanmaken medewerker.');
    }
  };

  const handleUpdateUser = async (e) => {
    e.preventDefault();
    if (editingUser.username.toLowerCase() === 'bendemen') {
      alert('Het hoofdaccount bendemen kan niet worden bewerkt.');
      setEditingUser(null);
      return;
    }
    try {
      const rawStoreId = editingUser.store_id;
      const storeIdStr = rawStoreId !== '' && rawStoreId !== null && rawStoreId !== 'null' && rawStoreId !== undefined ? String(rawStoreId) : null;
      
      const payload = { ...editingUser, store_id: storeIdStr };
      const res = await fetch('/api/admin/users', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.success) {
        alert('Medewerker bijgewerkt!');
        setEditingUser(null);
        fetchUsers();
      } else {
        alert('Fout: ' + (data.error || data.message));
      }
    } catch (err) {
      alert('Fout bij bijwerken medewerker.');
    }
  };

  const handleDeleteUser = async (id, username) => {
    if (username.toLowerCase() === 'bendemen') {
      alert('Het hoofdaccount bendemen kan niet worden verwijderd.');
      return;
    }
    if (!confirm(`Weet je zeker dat je gebruiker #${id} (${username}) wilt verwijderen?`)) return;

    try {
      const res = await fetch(`/api/admin/users?id=${id}`, { method: 'DELETE' });
      const data = await res.json();
      if (data.success) fetchUsers();
    } catch (err) {
      alert('Fout bij verwijderen gebruiker.');
    }
  };

  const handleCreateStore = async (e) => {
    e.preventDefault();
    try {
      const res = await fetch('/api/admin/store', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newStore)
      });
      const data = await res.json();
      if (data.success) {
        alert('Filiaal toegevoegd!');
        setNewStore({ store_name: '', address: '', kvk: '', btw: '', pickup_id: '', payment_methods: { sumup: true, manual_pin: true, cash: true } });
        fetchStores();
      } else {
        alert('Fout: ' + data.error);
      }
    } catch (err) {
      alert('Fout bij toevoegen filiaal.');
    }
  };

  const handleUpdateStore = async (e) => {
    e.preventDefault();
    try {
      const res = await fetch('/api/admin/store', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(editingStore)
      });
      const data = await res.json();
      if (data.success) {
        alert('Filiaal bijgewerkt!');
        setEditingStore(null);
        fetchStores();
      }
    } catch (err) {
      alert('Fout bij bijwerken filiaal.');
    }
  };

  const handleDeleteStore = async (storeId, storeName) => {
    if (stores.length <= 1) {
      alert('Er moet minimaal 1 actief filiaal aanwezig blijven.');
      return;
    }
    if (!confirm(`Filiaal "${storeName}" verwijderen?`)) return;

    try {
      const res = await fetch(`/api/admin/store?id=${storeId}`, { method: 'DELETE' });
      const data = await res.json();
      if (data.success) {
        fetchStores();
        fetchUsers();
      }
    } catch (err) {
      alert('Fout bij verwijderen.');
    }
  };

  const handlePairSumUp = async (e) => {
    e.preventDefault();
    setSumUpStatusMsg('Bezig met SumUp koppelen...');
    try {
      const res = await fetch('/api/sumup/proxy?action=pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairingCode, name: terminalName })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setSumUpStatusMsg('✅ SumUp apparaat succesvol gekoppeld!');
        setPairingCode('');
        setTerminalName('');
        fetchSumUpReaders();
      } else {
        setSumUpStatusMsg(`❌ Fout: ${data.error || 'Onbekende fout'}`);
      }
    } catch (err) {
      setSumUpStatusMsg('❌ Netwerkfout bij koppelen.');
    }
  };

  const handleUnlinkSumUp = async (readerId) => {
    if (!confirm(`Weet je zeker dat je SumUp apparaat ${readerId} wilt ontkoppelen?`)) return;

    try {
      const res = await fetch(`/api/sumup/proxy?action=unlink&readerId=${readerId}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      if (res.ok && data.success) {
        alert('SumUp apparaat succesvol ontkoppeld!');
        fetchSumUpReaders();
        fetchStores();
      } else {
        alert('Fout bij ontkoppelen: ' + (data.error || 'Onbekende fout'));
      }
    } catch (err) {
      alert('Netwerkfout bij ontkoppelen.');
    }
  };

  const handleAssignStoreToSumUp = async (readerId) => {
    const storeId = selectedStoreForReader[readerId];
    if (!storeId) {
      alert('Selecteer eerst een filiaal.');
      return;
    }

    try {
      const res = await fetch('/api/sumup/proxy?action=assign-store', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storeId, readerId })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        alert(data.message);
        fetchStores();
      } else {
        alert('Fout bij toewijzen: ' + (data.error || 'Onbekende fout'));
      }
    } catch (err) {
      alert('Netwerkfout bij toewijzen aan filiaal.');
    }
  };

  const currentOrders = orders.filter(o => orderSource === 'all' || (o.is_pos_purchase ?? isPosPurchase(o)) === (orderSource === 'pos')).slice(0, ordersPerPage);

  if (!currentUser) {
    return (
      <div className="min-h-screen bg-black flex flex-col items-center justify-center p-4">
        <div className="text-center space-y-2">
          <h1 className="text-white font-black text-xl tracking-wider">BDM ADMIN</h1>
          <div className="text-red-600 font-bold text-xs uppercase tracking-widest animate-pulse">
            Sessie controleren...
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-100 flex flex-col">
      <header className="bg-black text-white p-4 flex flex-col sm:flex-row justify-between items-center gap-3 shadow-md">
        <div className="flex items-center space-x-3">
          <span className="font-bold text-lg sm:text-xl tracking-wider text-center sm:text-left">BDM POS // Admin Dashboard</span>
        </div>
        <div className="flex items-center space-x-2">
          <Link href="/">
            <button className="bg-gray-800 hover:bg-gray-700 text-white px-3 py-2 rounded text-xs font-semibold transition w-full sm:w-auto">
              🛒 Terug naar Kassa
            </button>
          </Link>
        </div>
      </header>

      <div className="bg-white border-b px-4 sm:px-6 py-2 flex space-x-2 sm:space-x-4 shadow-sm overflow-x-auto no-scrollbar">
        <button onClick={() => setActiveTab('users')} className={`px-3 sm:px-4 py-2 rounded text-xs font-bold transition whitespace-nowrap ${activeTab === 'users' ? 'bg-red-600 text-white' : 'bg-gray-100 text-gray-700'}`}>👥 Medewerkers</button>
        <button onClick={() => setActiveTab('stores')} className={`px-3 sm:px-4 py-2 rounded text-xs font-bold transition whitespace-nowrap ${activeTab === 'stores' ? 'bg-red-600 text-white' : 'bg-gray-100 text-gray-700'}`}>📍 Filialen</button>
        <button onClick={() => setActiveTab('sumup')} className={`px-3 sm:px-4 py-2 rounded text-xs font-bold transition whitespace-nowrap ${activeTab === 'sumup' ? 'bg-red-600 text-white' : 'bg-gray-100 text-gray-700'}`}>💳 SumUp</button>
        <button onClick={() => setActiveTab('core')} className={`px-3 sm:px-4 py-2 rounded text-xs font-bold transition whitespace-nowrap ${activeTab === 'core' ? 'bg-red-600 text-white' : 'bg-gray-100 text-gray-700'}`}>🔌 Core-test</button>
        <button onClick={() => setActiveTab('orders')} className={`px-3 sm:px-4 py-2 rounded text-xs font-bold transition whitespace-nowrap ${activeTab === 'orders' ? 'bg-red-600 text-white' : 'bg-gray-100 text-gray-700'}`}>📦 Bestellingen</button>
        <button onClick={() => setActiveTab('paid-sales')} className={`px-3 sm:px-4 py-2 rounded text-xs font-bold transition whitespace-nowrap ${activeTab === 'paid-sales' ? 'bg-red-600 text-white' : 'bg-gray-100 text-gray-700'}`}>⚠️ Bestelherstel</button>
        <button onClick={() => setActiveTab('inventory')} className={`px-3 sm:px-4 py-2 rounded text-xs font-bold transition whitespace-nowrap ${activeTab === 'inventory' ? 'bg-red-600 text-white' : 'bg-gray-100 text-gray-700'}`}>📦 Voorraad & Variaties</button>
        <button onClick={() => { setActiveTab('exclusions'); if (selectedCatalogStoreId) fetchCatalogExclusions(selectedCatalogStoreId); }} className={`px-3 sm:px-4 py-2 rounded text-xs font-bold transition whitespace-nowrap ${activeTab === 'exclusions' ? 'bg-red-600 text-white' : 'bg-gray-100 text-gray-700'}`}>🚫 Productuitsluitingen</button>
      </div>

      <div className="flex-1 p-3 sm:p-6 max-w-7xl mx-auto w-full">
        {loading && activeTab !== 'inventory' ? (
          <div className="bg-white rounded-lg shadow p-8 sm:p-12 text-center space-y-2">
            <div className="text-red-600 font-black text-base sm:text-lg tracking-wider animate-pulse">ADMIN // GEGEVENS LADEN</div>
            <p className="text-xs text-gray-400 uppercase font-semibold">Even geduld, gegevens worden opgehaald...</p>
          </div>
        ) : (
          <>
            {activeTab === 'exclusions' && (
              <div className="space-y-5">
                <div className="bg-white rounded-lg shadow p-4 sm:p-6 space-y-3">
                  <div><h2 className="font-bold text-base">Producten en categorieën uitsluiten per filiaal</h2><p className="text-xs text-gray-500">Uitsluitingen gelden alleen voor het geselecteerde filiaal. De webshop blijft ongewijzigd.</p></div>
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <label className="text-xs font-bold text-gray-700">Filiaal</label>
                    <select value={selectedCatalogStoreId} onChange={e => {
                      const id = e.target.value;
                      setSelectedCatalogStoreId(id);
                      localStorage.setItem('admin_catalog_store_id', id);
                      setExclusionSearch('');
                      fetchCatalogExclusions(id);
                      fetch(`/api/woocommerce/products?include_excluded=1&store_id=${encodeURIComponent(id)}&_sync=${Date.now()}`, { cache: 'no-store' }).then(r => r.json()).then(data => {
                        if (data.success) {
                          setProducts(data.products || []);
                          setAllCatalogProducts(data.allProducts || data.products || []);
                          setCatalogCategories(data.catalogCategories || []);
                        }
                      }).catch(err => console.error('Filiaalcatalogus ophalen mislukt:', err));
                    }} className="border rounded p-2 text-xs min-w-[220px]">
                      <option value="">Selecteer filiaal...</option>
                      {stores.map(store => <option key={store.id || store.store_id} value={store.id || store.store_id}>{store.store_name || store.name}</option>)}
                    </select>
                  </div>
                  <input value={exclusionSearch} onChange={e => setExclusionSearch(e.target.value)} placeholder="Zoek product of categorie..." className="w-full border rounded p-2.5 text-xs" />
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                    <section className="border rounded p-3 space-y-2">
                      <h3 className="font-bold text-sm">Categorieën ({catalogCategories.length})</h3>
                      <p className="text-[11px] text-gray-500">Een uitgesloten categorie verbergt producten uit die categorie volledig in de POS, ook als ze daarnaast aan de hoofdcategorie zijn gekoppeld. Uitsluiten werkt ook door naar onderliggende subcategorieën; een uitgesloten subcategorie verbergt nooit producten die alleen aan de hoofdcategorie zijn gekoppeld. 0 = standaard; 1–999 = belangrijker.</p>
                      <div className="max-h-[55vh] overflow-y-auto space-y-1">
                        {(() => {
                          const byParent = new Map();
                          catalogCategories.forEach(category => {
                            const parent = Number(category.parent || 0);
                            if (!byParent.has(parent)) byParent.set(parent, []);
                            byParent.get(parent).push(category);
                          });
                          byParent.forEach(items => items.sort((a,b) => a.name.localeCompare(b.name)));
                          const rows = [];
                          const walk = (parent, depth, ancestors = new Set()) => (byParent.get(parent) || []).forEach(category => {
                            if (ancestors.has(Number(category.id))) return;
                            rows.push({ category, depth });
                            const next = new Set(ancestors); next.add(Number(category.id));
                            walk(Number(category.id), depth + 1, next);
                          });
                          walk(0, 0);
                          const query = exclusionSearch.toLowerCase();
                          return rows.filter(({category}) => !query || category.name.toLowerCase().includes(query)).map(({category, depth}) => {
                            const id = String(category.id);
                            const rule = categoryRules[id] || { excluded: excludedCategories.includes(id), priority: 0 };
                            return <div key={id} className="flex items-center gap-2 text-xs p-2 hover:bg-gray-50 rounded border-b border-gray-100" style={{ paddingLeft: `${8 + depth * 18}px` }}>
                              <input type="checkbox" aria-label={`Categorie ${category.name} uitsluiten`} checked={rule.excluded === true} onChange={e => {
                                const excluded = e.target.checked;
                                setCategoryRules(prev => {
                                  const next = { ...prev, [id]: { ...prev[id], excluded, priority: Number(prev[id]?.priority) || 0 } };
                                  // Exception: excluding a parent also excludes every descendant.
                                  // Re-enabling a parent does not silently re-enable children;
                                  // child exclusions remain independently manageable.
                                  if (excluded) {
                                    const descendants = new Set();
                                    const collect = parentId => catalogCategories.forEach(child => {
                                      if (Number(child.parent || 0) === Number(parentId) && !descendants.has(String(child.id))) {
                                        descendants.add(String(child.id));
                                        collect(child.id);
                                      }
                                    });
                                    collect(id);
                                    descendants.forEach(childId => {
                                      next[childId] = { ...next[childId], excluded: true, priority: Number(next[childId]?.priority) || 0 };
                                    });
                                  }
                                  return next;
                                });
                              }} />
                              <span className="flex-1 min-w-0 truncate">{depth > 0 ? '↳ ' : ''}{category.name}</span>
                              <label className="flex items-center gap-1 text-gray-500 whitespace-nowrap">Prio
                                <input type="number" min="0" max="999" value={rule.priority ?? 0} onChange={e => setCategoryRules(prev => ({ ...prev, [id]: { ...prev[id], excluded: prev[id]?.excluded === true, priority: Math.max(0, Math.min(999, Number(e.target.value) || 0)) } }))} className="w-14 border rounded px-1.5 py-1 text-right text-xs" />
                              </label>
                            </div>;
                          });
                        })()}
                      </div>
                    </section>
                    <section className="border rounded p-3 space-y-2">
                      <h3 className="font-bold text-sm">Producten ({allCatalogProducts.length})</h3>
                      <div className="max-h-[55vh] overflow-y-auto space-y-1">
                        {allCatalogProducts.filter(p => (p.name || '').toLowerCase().includes(exclusionSearch.toLowerCase())).sort((a,b)=>a.name.localeCompare(b.name)).map(p => (
                          <label key={p.id} className="flex items-center gap-2 text-xs p-2 hover:bg-gray-50 rounded"><input type="checkbox" checked={excludedProducts.includes(Number(p.id))} onChange={e => setExcludedProducts(prev => e.target.checked ? [...prev, Number(p.id)] : prev.filter(id => id !== Number(p.id)))} /><span className="truncate">{p.name}</span><span className="ml-auto text-gray-400">#{p.id}</span></label>
                        ))}
                      </div>
                    </section>
                  </div>
                  <div className="flex justify-end"><button onClick={saveCatalogExclusions} disabled={exclusionsSaving} className="bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold px-5 py-2.5 rounded text-xs">{exclusionsSaving ? 'OPSLAAN...' : 'UITSUITINGEN OPSLAAN'}</button></div>
                </div>
              </div>
            )}

            {activeTab === 'users' && (
              <div className="space-y-6">
                <div className="bg-white rounded-lg shadow p-4 sm:p-6">
                  <h3 className="text-sm sm:text-md font-bold mb-4">Nieuwe Medewerker</h3>
                  <form onSubmit={handleCreateUser} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                    <input type="text" placeholder="Gebruikersnaam" value={newUser.username} onChange={(e) => setNewUser({...newUser, username: e.target.value})} className="p-2.5 sm:p-2 border rounded text-xs" required />
                    <input type="password" placeholder="Wachtwoord" value={newUser.password} onChange={(e) => setNewUser({...newUser, password: e.target.value})} className="p-2.5 sm:p-2 border rounded text-xs" required />
                    <select value={newUser.role} onChange={(e) => setNewUser({...newUser, role: e.target.value})} className="p-2.5 sm:p-2 border rounded text-xs">
                      <option value="cashier">Cashier</option>
                      <option value="admin">Admin</option>
                      <option value="super_admin">Super Admin</option>
                    </select>
                    <select value={newUser.store_id || ''} onChange={(e) => setNewUser({...newUser, store_id: e.target.value})} className="p-2.5 sm:p-2 border rounded text-xs">
                      <option value="">Kies Filiaal</option>
                      {stores.map(s => <option key={s.id || s.store_id} value={s.id || s.store_id}>{s.store_name || s.name}</option>)}
                    </select>
                    <button type="submit" className="bg-red-600 hover:bg-red-700 text-white font-bold p-2.5 sm:p-2 rounded text-xs uppercase sm:col-span-2 lg:col-span-1">Aanmaken</button>
                  </form>
                </div>

                <div className="bg-white rounded-lg shadow p-4 sm:p-6">
                  <h3 className="text-sm sm:text-md font-bold mb-4">Medewerkers ({users.length})</h3>
                  <div className="overflow-x-auto -mx-4 sm:mx-0">
                    <table className="w-full text-left text-xs divide-min min-w-[500px]">
                      <thead><tr className="bg-gray-50"><th className="p-3">ID</th><th className="p-3">Naam</th><th className="p-3">Rol</th><th className="p-3">Filiaal</th><th className="p-3 text-right">Acties</th></tr></thead>
                      <tbody className="divide-y">
                        {users.map(u => {
                          const matchedStore = stores.find(s => String(s.id || s.store_id) === String(u.store_id));
                          const isBendemen = u.username.toLowerCase() === 'bendemen';
                          return (
                            <tr key={u.id} className="hover:bg-gray-50">
                              <td className="p-3">#{u.id}</td>
                              <td className="p-3 font-bold">{u.username}</td>
                              <td className="p-3"><span className="bg-gray-200 px-2 py-0.5 rounded uppercase font-semibold text-[10px]">{u.role}</span></td>
                              <td className="p-3 font-semibold text-gray-700">{matchedStore ? (matchedStore.store_name || matchedStore.name) : 'Geen'}</td>
                              <td className="p-3 text-right space-x-2">
                                {!isBendemen && (
                                  <>
                                    <button onClick={() => setEditingUser(u)} className="text-blue-600 font-bold hover:underline p-1">Bewerken</button>
                                    <button onClick={() => handleDeleteUser(u.id, u.username)} className="text-red-600 font-bold hover:underline p-1">Verwijderen</button>
                                  </>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'stores' && (
              <div className="space-y-6">
                <div className="bg-white rounded-lg shadow p-4 sm:p-6">
                  <h3 className="text-sm sm:text-md font-bold mb-4">Nieuw Filiaal</h3>
                  <form onSubmit={handleCreateStore} className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <input type="text" placeholder="Naam Filiaal" value={newStore.store_name} onChange={(e) => setNewStore({...newStore, store_name: e.target.value})} className="p-2.5 sm:p-2 border rounded text-xs" required />
                    <input type="text" placeholder="Adres" value={newStore.address} onChange={(e) => setNewStore({...newStore, address: e.target.value})} className="p-2.5 sm:p-2 border rounded text-xs" required />
                    <input type="text" placeholder="KvK Nummer" value={newStore.kvk} onChange={(e) => setNewStore({...newStore, kvk: e.target.value})} className="p-2.5 sm:p-2 border rounded text-xs" required />
                    <input type="text" placeholder="BTW Nummer" value={newStore.btw} onChange={(e) => setNewStore({...newStore, btw: e.target.value})} className="p-2.5 sm:p-2 border rounded text-xs" required />
                    <input type="text" placeholder="Pickup ID" value={newStore.pickup_id} onChange={(e) => setNewStore({...newStore, pickup_id: e.target.value})} className="p-2.5 sm:p-2 border rounded text-xs sm:col-span-2" />
                    
                    {/* Betaalmethodes selectie voor nieuw filiaal */}
                    <div className="sm:col-span-2 space-y-1 bg-gray-50 p-3 rounded border">
                      <label className="text-xs font-bold text-gray-700 block mb-2">Actieve Betaalmethodes</label>
                      <div className="flex gap-6 text-xs">
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input 
                            type="checkbox" 
                            checked={newStore.payment_methods?.sumup ?? true} 
                            onChange={(e) => setNewStore({...newStore, payment_methods: {...newStore.payment_methods, sumup: e.target.checked}})} 
                          />
                          SumUp
                        </label>
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input 
                            type="checkbox" 
                            checked={newStore.payment_methods?.manual_pin ?? true} 
                            onChange={(e) => setNewStore({...newStore, payment_methods: {...newStore.payment_methods, manual_pin: e.target.checked}})} 
                          />
                          Handmatige Pin
                        </label>
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input 
                            type="checkbox" 
                            checked={newStore.payment_methods?.cash ?? true} 
                            onChange={(e) => setNewStore({...newStore, payment_methods: {...newStore.payment_methods, cash: e.target.checked}})} 
                          />
                          Contant
                        </label>
                      </div>
                    </div>

                    <button type="submit" className="bg-red-600 text-white font-bold p-2.5 sm:p-2 rounded text-xs uppercase sm:col-span-2">Aanmaken</button>
                  </form>
                </div>

                <div className="bg-white rounded-lg shadow p-4 sm:p-6">
                  <h3 className="text-sm sm:text-md font-bold mb-4">Filialen ({stores.length})</h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {stores.map(s => (
                      <div key={s.id || s.store_id} className="border p-4 rounded-lg bg-gray-50 flex flex-col justify-between space-y-3">
                        <div>
                          <div className="font-bold text-sm text-red-600">{s.store_name || s.name}</div>
                          <div className="text-xs text-gray-500 mt-1">📍 {s.address}</div>
                          <div className="text-xs text-gray-600 mt-1">KvK: {s.kvk} | BTW: {s.btw}</div>
                          <div className="text-xs text-gray-700 mt-2 font-mono">SumUp ID: <span className="font-bold">{s.terminal_id || 'Niet gekoppeld'}</span></div>
                          <div className="text-xs text-gray-600 mt-2">
                            Betaalmethodes: <span className="font-semibold">
                              {[
                                s.payment_methods?.sumup !== false ? 'SumUp' : null,
                                s.payment_methods?.manual_pin !== false ? 'Pin' : null,
                                s.payment_methods?.cash !== false ? 'Contant' : null
                              ].filter(Boolean).join(', ') || 'Geen'}
                            </span>
                          </div>
                        </div>
                        <div className="text-right space-x-2 pt-2 border-t">
                          <button onClick={() => setEditingStore(s)} className="text-xs bg-black text-white px-3 py-1.5 rounded font-bold">Bewerken</button>
                          <button onClick={() => handleDeleteStore(s.id || s.store_id, s.store_name || s.name)} className="text-xs bg-red-600 text-white px-3 py-1.5 rounded font-bold">Verwijderen</button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'core' && <CoreDiagnosticsPanel />}

            {activeTab === 'sumup' && (
              <div className="space-y-6">
                <div className="bg-white rounded-lg shadow p-4 sm:p-6 space-y-4">
                  <div className="flex justify-between items-center border-b pb-3">
                    <h3 className="text-sm sm:text-md font-bold">💳 SumUp Apparaat & Koppeling Beheer</h3>
                    <button onClick={fetchSumUpReaders} className="bg-black text-white px-3 py-1.5 rounded text-xs font-bold">🔄 Ververs SumUp Apparaten</button>
                  </div>

                  <form onSubmit={handlePairSumUp} className="bg-gray-50 p-4 rounded border space-y-3">
                    <h4 className="font-bold text-xs uppercase tracking-wider">Nieuw SumUp Apparaat Koppelen</h4>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <input
                        type="text"
                        placeholder="Pairing Code (van scherm SumUp Solo)"
                        value={pairingCode}
                        onChange={(e) => setPairingCode(e.target.value)}
                        className="p-2 border rounded text-xs"
                        required
                      />
                      <input
                        type="text"
                        placeholder="Naam (bijv. Kassa Balie 1)"
                        value={terminalName}
                        onChange={(e) => setTerminalName(e.target.value)}
                        className="p-2 border rounded text-xs"
                      />
                      <button type="submit" className="bg-red-600 hover:bg-red-700 text-white font-bold p-2 rounded text-xs uppercase">Koppelen</button>
                    </div>
                    {sumUpStatusMsg && <p className="text-xs font-bold text-gray-700">{sumUpStatusMsg}</p>}
                  </form>

                  <div className="space-y-3">
                    <h4 className="font-bold text-xs uppercase tracking-wider">Gekoppelde SumUp Apparaten op Account</h4>
                    <div className="divide-y border rounded">
                      {sumUpReaders.length === 0 ? (
                        <p className="p-6 text-center text-xs text-gray-400">Geen SumUp apparaten gevonden of geen verbinding met de microservice.</p>
                      ) : (
                        sumUpReaders.map((r) => (
                          <div key={r.id} className="p-3 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 bg-white">
                            <div>
                              <div className="font-bold text-xs">{r.name || 'SumUp Apparaat'}</div>
                              <div className="text-[11px] font-mono text-gray-500">ID: {r.id} | Status: {r.status || 'Actief'}</div>
                            </div>
                            <div className="flex items-center gap-2 w-full sm:w-auto">
                              <select
                                className="border p-1.5 rounded text-xs"
                                value={selectedStoreForReader[r.id] || ''}
                                onChange={(e) => setSelectedStoreForReader({ ...selectedStoreForReader, [r.id]: e.target.value })}
                              >
                                <option value="">-- Selecteer Filiaal --</option>
                                {stores.map(s => (
                                  <option key={s.id || s.store_id} value={s.id || s.store_id}>
                                    {s.store_name || s.name}
                                  </option>
                                ))}
                              </select>
                              <button
                                onClick={() => handleAssignStoreToSumUp(r.id)}
                                className="bg-blue-600 hover:bg-blue-700 text-white px-3 py-1.5 rounded text-xs font-bold"
                              >
                                Koppel aan Filiaal
                              </button>
                              <button
                                onClick={() => handleUnlinkSumUp(r.id)}
                                className="bg-red-600 hover:bg-red-700 text-white px-3 py-1.5 rounded text-xs font-bold"
                              >
                                Ontkoppelen
                              </button>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {correctingOrderId !== null && <OrderCorrection key={correctingOrderId} orderId={correctingOrderId} products={allCatalogProducts.length ? allCatalogProducts : products} onClose={() => setCorrectingOrderId(null)} onSaved={(updated, refreshFailed) => { setCorrectingOrderId(null); orderRequest.current++; orderInFlight.current = false; setOrdersLoading(false); orderPageCache.current.clear(); if (updated) setOrders(current => current.map(o => Number(o.id) === Number(updated.id) ? { ...o, total: updated.total ?? o.total, status: updated.status ?? o.status } : o)); if (refreshFailed) setOrdersError('Correctie opgeslagen in WooCommerce. Overzicht wordt opnieuw gesynchroniseerd.'); fetchOrders(false, refreshFailed === true); }} />}
            {activeTab === 'paid-sales' && <PaidSaleRecovery />}

             {activeTab === 'orders' && (
              <div className="bg-white rounded-lg shadow p-4 sm:p-6">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-4">
                  <div>
                    <h3 className="text-sm sm:text-md font-bold">📦 Live Bestellingen ({orderTotal ?? `${orders.length} op deze pagina`})</h3>
                    <p className="text-xs text-gray-500">Automatische verversing op de achtergrond.</p>
                    {orderSync && <p className="text-xs text-gray-600" role="status">{orderSync.finished ? "Synchronisatie afgerond" : "Synchronisatie bezig"} — {orderSync.indexed.toLocaleString("nl-NL")} bestellingen opgeslagen{!orderSync.finished ? ` (batch ${orderSync.next_page})` : ""}.</p>}
                  </div>
                  <button onClick={() => { orderPageCache.current.clear(); fetchOrders(false, true); }} disabled={ordersLoading} className="bg-black disabled:opacity-50 text-white px-3 py-2 rounded text-xs font-bold">{ordersLoading ? 'LADEN...' : '↻ BESTELLINGEN VERVERSEN'}</button>
                </div>
                <div className="flex gap-2 mb-4">{[['pos','POS'],['online','Online'],['all','Alles']].map(([value,label]) => <button key={value} type="button" aria-pressed={orderSource === value} onClick={() => { if (value !== orderSource) { orderRequest.current++; setOrders([]); setOrderTotal(null); setOrderTotalPages(1); setCurrentPage(1); setOrderSource(value); } }} className={'rounded px-4 py-2 text-sm font-bold ' + (orderSource === value ? 'bg-red-600 text-white' : 'bg-gray-100')}>{label}</button>)}</div>
                {ordersError && <p className="mb-3 rounded border border-red-200 bg-red-50 p-3 text-xs text-red-700">{ordersError}</p>}
                {ordersLoading && orders.length === 0 && <p className="py-6 text-center text-xs text-gray-500">Bestellingen ophalen...</p>}
                <div className="overflow-x-auto -mx-4 sm:mx-0">
                  <table className="w-full text-left text-xs divide-y mb-4 min-w-[500px]">
                    <thead><tr className="bg-gray-50"><th className="p-3">Order</th><th className="p-3">Intern aankoopkenmerk</th><th className="p-3">Klant</th><th className="p-3">Status</th><th className="p-3">Totaal</th><th className="p-3">Acties</th></tr></thead>
                    <tbody className="divide-y">
                      {currentOrders.map(o => (
                        <tr key={o.id} className="hover:bg-gray-50">
                          <td className="p-3 font-bold">#{o.number || o.id}</td>
                          <td className="p-3 font-mono whitespace-nowrap">{o.pos_purchase_reference || getPosPurchaseReference(o) || "—"}</td>
                          <td className="p-3">{o.billing?.first_name} {o.billing?.last_name}</td>
                          <td className="p-3">
                            <select value={o.status} onChange={(e) => handleUpdateOrderStatus(o.id, e.target.value)} className="border rounded p-1.5 text-xs font-bold">
                              <option value="pending">Pending</option>
                              <option value="processing">Processing</option>
                              <option value="completed">Completed</option>
                              <option value="cancelled">Cancelled</option>
                            </select>
                          </td>
                          <td className="p-3 font-bold text-red-600">€{parseFloat(o.total || 0).toFixed(2)}</td>
                          <td className="p-3">{o.status === 'completed' && (o.is_pos_purchase ?? isPosPurchase(o)) && <button type="button" className="border rounded px-2 py-1 font-bold" onClick={() => setCorrectingOrderId(o.id)}>Bewerken</button>}</td>
                        </tr>
                      ))}
                      {!ordersLoading && !ordersError && currentOrders.length === 0 && (
                        <tr><td colSpan="6" className="p-6 text-center text-xs text-gray-500">Geen bestellingen gevonden.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <button type="button" disabled={currentPage <= 1} onClick={() => setCurrentPage(p => p - 1)} className="border rounded px-3 py-2 disabled:opacity-40">Vorige</button>
                  <span>Pagina {currentPage}{orderTotal !== null ? ` van ${orderTotalPages}` : ''}</span>
                  <button type="button" disabled={currentPage >= orderTotalPages} onClick={() => setCurrentPage(p => p + 1)} className="border rounded px-3 py-2 disabled:opacity-40">Volgende</button>
                </div>
              </div>
            )}

            {activeTab === 'inventory' && (
              <div className="bg-white rounded-lg shadow p-4 sm:p-6">
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 mb-4">
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <h3 className="text-sm sm:text-md font-bold">📦 Producten & Variaties Voorraad ({products.length})</h3>
                    <select value={selectedCatalogStoreId} onChange={async e => {
                      const id = e.target.value;
                      setSelectedCatalogStoreId(id);
                      localStorage.setItem('admin_catalog_store_id', id);
                      if (!id) {
                        setProducts([]);
                        setAllCatalogProducts([]);
                        return;
                      }
                      try {
                        await fetchCatalogExclusions(id);
                        const response = await fetch(`/api/woocommerce/products?include_excluded=1&fresh=1&store_id=${encodeURIComponent(id)}&_sync=${Date.now()}`, { cache: 'no-store' });
                        const data = await response.json();
                        if (!response.ok || !data.success || data.stale) throw new Error(data.error || 'Voorraad kon niet worden ververst.');
                        const visibleProducts = Array.isArray(data.products) ? data.products : [];
                        const sourceProducts = Array.isArray(data.allProducts) ? data.allProducts : visibleProducts;
                        setProducts(visibleProducts);
                        setAllCatalogProducts(sourceProducts);
                        setCatalogCategories(data.catalogCategories || []);
                        localStorage.setItem('admin_products', JSON.stringify(visibleProducts));
                        localStorage.setItem('admin_all_catalog_products', JSON.stringify(sourceProducts));
                        localStorage.setItem('admin_catalog_categories', JSON.stringify(data.catalogCategories || []));
                        localStorage.setItem('pos_cached_products_' + id, JSON.stringify(visibleProducts));
                        localStorage.setItem('pos_cached_products_updated_at_' + id, String(Date.now()));
                        localStorage.setItem('pos_category_rules_' + id, JSON.stringify(data.categoryRules || {}));
                        window.dispatchEvent(new CustomEvent('pos:inventory-synced', { detail: { products: visibleProducts, storeId: id } }));
                      } catch (error) {
                        console.error('Voorraad voor geselecteerd filiaal verversen mislukt:', error);
                        alert(error.message || 'Voorraad kon niet worden ververst.');
                      }
                    }} className="border rounded p-2 text-xs">
                      <option value="">Selecteer filiaal...</option>
                      {stores.map(store => <option key={store.id || store.store_id} value={store.id || store.store_id}>{store.store_name || store.name}</option>)}
                    </select>
                  </div>
                  <button onClick={handleManualSyncProducts} disabled={loading} className="bg-black text-white px-3 py-2 rounded text-xs font-bold w-full sm:w-auto">🔄 Sync</button>
                </div>

                <div className="overflow-x-auto -mx-4 sm:mx-0">
                  <table className="w-full text-left text-xs divide-y min-w-[600px]">
                    <thead>
                      <tr className="bg-gray-50">
                        <th className="p-3">ID</th>
                        <th className="p-3">Naam</th>
                        <th className="p-3">Prijs</th>
                        <th className="p-3">Voorraad</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {products.map(product => {
                        const productVariations = Array.isArray(product.variations_data) && product.variations_data.length > 0 
                          ? product.variations_data 
                          : (Array.isArray(product.variations) && typeof product.variations[0] === 'object' ? product.variations : []);

                        return (
                          <React.Fragment key={product.id}>
                            <tr className="hover:bg-gray-50 font-semibold">
                              <td className="p-3">#{product.id}</td>
                              <td className="p-3">
                                {product.name} 
                                {product.type === 'variable' && (
                                  <span className="text-[10px] bg-black text-white px-1.5 py-0.5 rounded ml-2 uppercase">Variabel</span>
                                )}
                              </td>
                              <td className="p-3 text-red-600">
                                {product.price ? `€${parseFloat(product.price).toFixed(2)}` : 'Vanaf prijs'}
                              </td>
                              <td className="p-3">
                                {product.stock_quantity !== null && product.stock_quantity !== undefined 
                                  ? <span className={`px-2 py-0.5 rounded text-white font-bold ${product.stock_quantity <= 0 ? 'bg-red-600' : 'bg-green-600'}`}>{product.stock_quantity}</span>
                                  : 'N.v.t.'}
                              </td>
                            </tr>
                            
                            {product.type === 'variable' && productVariations.map(v => {
                              const attrText = formatAttributes(v.attributes) || `Variatie #${v.id}`;

                              return (
                                <tr key={`var_${v.id}`} className="bg-gray-50 text-gray-600">
                                  <td className="p-3 pl-6 font-mono text-[11px]">↳ #{v.id}</td>
                                  <td className="p-3 italic">
                                    &nbsp;&nbsp;└ {attrText}
                                  </td>
                                  <td className="p-3">€{parseFloat(v.price || product.price || 0).toFixed(2)}</td>
                                  <td className="p-3">
                                    {v.stock_quantity !== null && v.stock_quantity !== undefined 
                                      ? <span className={`px-2 py-0.5 rounded text-white font-bold text-[10px] ${v.stock_quantity <= 0 ? 'bg-red-500' : 'bg-green-500'}`}>{v.stock_quantity}</span>
                                      : 'N.v.t.'}
                                  </td>
                                </tr>
                              );
                            })}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {editingUser && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
          <form onSubmit={handleUpdateUser} className="bg-white rounded-lg p-6 max-w-sm w-full space-y-3 shadow-xl">
            <h3 className="text-md font-bold">Medewerker Bewerken</h3>
            <input type="text" value={editingUser.username} onChange={(e) => setEditingUser({...editingUser, username: e.target.value})} className="w-full p-2.5 border rounded text-xs" required />
            <select value={editingUser.role} onChange={(e) => setEditingUser({...editingUser, role: e.target.value})} className="w-full p-2.5 border rounded text-xs">
              <option value="cashier">Cashier</option>
              <option value="admin">Admin</option>
              <option value="super_admin">Super Admin</option>
            </select>
            <div className="flex space-x-2 pt-2">
              <button type="button" onClick={() => setEditingUser(null)} className="w-1/2 bg-gray-200 py-2.5 rounded text-xs font-bold">Annuleren</button>
              <button type="submit" className="w-1/2 bg-red-600 text-white py-2.5 rounded text-xs font-bold">Opslaan</button>
            </div>
          </form>
        </div>
      )}

      {editingStore && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
          <form onSubmit={handleUpdateStore} className="bg-white rounded-lg p-6 max-w-sm w-full space-y-3 shadow-xl max-h-[90vh] overflow-y-auto">
            <h3 className="text-md font-bold">Filiaal Bewerken</h3>
            <div className="space-y-3">
              <div>
                <label className="text-xs font-bold text-gray-600 block mb-1">Naam Filiaal</label>
                <input type="text" value={editingStore.store_name || editingStore.name || ''} onChange={(e) => setEditingStore({...editingStore, store_name: e.target.value})} className="w-full p-2.5 border rounded text-xs" required />
              </div>
              <div>
                <label className="text-xs font-bold text-gray-600 block mb-1">Adres</label>
                <input type="text" value={editingStore.address || ''} onChange={(e) => setEditingStore({...editingStore, address: e.target.value})} className="w-full p-2.5 border rounded text-xs" required />
              </div>
              <div>
                <label className="text-xs font-bold text-gray-600 block mb-1">KvK Nummer</label>
                <input type="text" value={editingStore.kvk || ''} onChange={(e) => setEditingStore({...editingStore, kvk: e.target.value})} className="w-full p-2.5 border rounded text-xs" />
              </div>
              <div>
                <label className="text-xs font-bold text-gray-600 block mb-1">BTW Nummer</label>
                <input type="text" value={editingStore.btw || ''} onChange={(e) => setEditingStore({...editingStore, btw: e.target.value})} className="w-full p-2.5 border rounded text-xs" />
              </div>
              <div>
                <label className="text-xs font-bold text-gray-600 block mb-1">Pickup ID</label>
                <input type="text" value={editingStore.pickup_id || ''} onChange={(e) => setEditingStore({...editingStore, pickup_id: e.target.value})} className="w-full p-2.5 border rounded text-xs" />
              </div>

              {/* Betaalmethodes selectie bij bewerken */}
              <div className="space-y-1 bg-gray-50 p-3 rounded border">
                <label className="text-xs font-bold text-gray-700 block mb-2">Actieve Betaalmethodes</label>
                <div className="flex flex-col gap-2 text-xs">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input 
                      type="checkbox" 
                      checked={editingStore.payment_methods?.sumup ?? true} 
                      onChange={(e) => setEditingStore({...editingStore, payment_methods: {...editingStore.payment_methods, sumup: e.target.checked}})} 
                    />
                    SumUp
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input 
                      type="checkbox" 
                      checked={editingStore.payment_methods?.manual_pin ?? true} 
                      onChange={(e) => setEditingStore({...editingStore, payment_methods: {...editingStore.payment_methods, manual_pin: e.target.checked}})} 
                    />
                    Handmatige Pin
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input 
                      type="checkbox" 
                      checked={editingStore.payment_methods?.cash ?? true} 
                      onChange={(e) => setEditingStore({...editingStore, payment_methods: {...editingStore.payment_methods, cash: e.target.checked}})} 
                    />
                    Contant
                  </label>
                </div>
              </div>
            </div>
            <div className="flex space-x-2 pt-2">
              <button type="button" onClick={() => setEditingStore(null)} className="w-1/2 bg-gray-200 py-2.5 rounded text-xs font-bold">Annuleren</button>
              <button type="submit" className="w-1/2 bg-red-600 text-white py-2.5 rounded text-xs font-bold">Opslaan</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}