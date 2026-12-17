import db from '../../../lib/db';
import { requireSession } from '../../../lib/session';

const PROTECTED_STORE_ID = 'store_ons_winkeltje';
const PROTECTED_STORE_NAME = 'ons winkeltje';

// Coalesce probes across tills and cap the lifetime of a stalled database
// operation. A timed-out query is not replaced until it actually settles.
let healthQuery = null;
let healthResult = null;
let healthCheckedAt = 0;
async function checkDatabaseHealth() {
  if (healthResult !== null && Date.now() - healthCheckedAt < 500) return healthResult;
  if (!healthQuery) {
    healthQuery = db.query({ sql: 'SELECT 1 AS ok', timeout: 1200 })
      .then(() => true, () => false)
      .then(healthy => {
        healthResult = healthy;
        healthCheckedAt = Date.now();
        return healthy;
      }).finally(() => { healthQuery = null; });
  }
  let timer;
  try {
    return await Promise.race([healthQuery, new Promise(resolve => { timer = setTimeout(() => resolve(false), 1400); })]);
  } finally { clearTimeout(timer); }
}


export default async function handler(req, res) {
  const { method } = req;

  // Real POS health probe. The checkout depends on the VPS, MySQL
  // idempotency table and WooCommerce, so browser connectivity alone is not
  // enough to decide whether an order can be sent directly.
  if (method === 'GET' && (Object.prototype.hasOwnProperty.call(req.query, 'healthcheck') || Object.prototype.hasOwnProperty.call(req.query, '_pos_health'))) {
    res.setHeader('Cache-Control', 'private, no-store, no-cache, max-age=0, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    const startedAt = Date.now();
    const healthy = await checkDatabaseHealth();
    return res.status(200).json({
      success: true, online: healthy, pos: true, database: healthy,
      woocommerce: null, latencyMs: Date.now() - startedAt, timestamp: Date.now()
    });
  }

  const session = await requireSession(req, res, method === 'GET' ? {} : { roles: ['admin', 'super_admin', 'administrator'] });
  if (!session) return;

  if (method === 'GET') {
    try {
      // The database is the single source of truth. No default/fallback
      // branch is inserted or invented here.
      const [rows] = await db.query('SELECT * FROM stores ORDER BY store_name ASC');
      const formattedStores = (Array.isArray(rows) ? rows : []).map((s) => {
        let pm = s.payment_methods;
        if (typeof pm === 'string') {
          try { pm = JSON.parse(pm); } catch (e) { pm = { sumup: true, manual_pin: true, cash: true }; }
        }
        return {
          ...s,
          id: s.id,
          store_id: s.id,
          store_name: s.store_name || 'Onbekend Filiaal',
          kvk: s.kvk || '',
          btw: s.btw || '',
          terminal_id: s.terminal_id || null,
          payment_methods: pm || { sumup: true, manual_pin: true, cash: true }
        };
      });
      const role = String(session.role || '').toLowerCase();
      const isAdmin = ['admin', 'super_admin', 'administrator'].includes(role) ||
        String(session.username || '').toLowerCase() === 'bendemen';
      const assignedIds = String(session.store_id || '').split(',').map(id => id.trim()).filter(Boolean);
      const visibleStores = isAdmin
        ? formattedStores
        : formattedStores.filter(store => assignedIds.includes(String(store.id ?? store.store_id ?? '')));
      return res.status(200).json({ success: true, stores: visibleStores });
    } catch (error) {
      console.error('Fout bij ophalen winkels:', error);
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  if (method === 'POST') {
    const { store_name, address, receipt_header, receipt_footer, pickup_id, terminal_id, kvk, btw, payment_methods } = req.body;
    if (!store_name || !store_name.trim()) return res.status(400).json({ success: false, error: 'De filiaalnaam (store_name) is verplicht.' });
    try {
      const customId = `store_${Date.now()}`;
      const paymentMethodsJson = JSON.stringify(payment_methods || { sumup: true, manual_pin: true, cash: true });
      await db.query('INSERT INTO stores (id, store_name, address, receipt_header, receipt_footer, pickup_id, terminal_id, kvk, btw, payment_methods) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [customId, store_name.trim(), address || null, receipt_header || null, receipt_footer || null, pickup_id || null, terminal_id || null, kvk || null, btw || null, paymentMethodsJson]);
      return res.status(200).json({ success: true, id: customId });
    } catch (error) {
      console.error('Fout bij toevoegen winkel:', error);
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  if (method === 'PUT') {
    const { id, store_id, store_name, address, receipt_header, receipt_footer, pickup_id, terminal_id, kvk, btw, payment_methods } = req.body;
    const targetId = id || store_id;
    if (!targetId) return res.status(400).json({ success: false, error: 'Filiaal-ID ontbreekt.' });
    if (!store_name || !store_name.trim()) return res.status(400).json({ success: false, error: 'De filiaalnaam (store_name) is verplicht.' });
    try {
      // The protected branch may be edited, but it can never be renamed away
      // from its protected identity or removed.
      if (String(targetId) === PROTECTED_STORE_ID && store_name.trim().toLowerCase() !== PROTECTED_STORE_NAME) {
        return res.status(403).json({ success: false, error: 'Ons Winkeltje kan niet worden hernoemd.' });
      }

      const paymentMethodsJson = JSON.stringify(payment_methods || { sumup: true, manual_pin: true, cash: true });
      const cleanTerminalId = terminal_id && terminal_id !== '' && terminal_id !== 'null' ? terminal_id : null;
      await db.query('UPDATE stores SET store_name = ?, address = ?, receipt_header = ?, receipt_footer = ?, pickup_id = ?, terminal_id = ?, kvk = ?, btw = ?, payment_methods = ? WHERE id = ?', [store_name.trim(), address || null, receipt_header || null, receipt_footer || null, pickup_id || null, cleanTerminalId, kvk || null, btw || null, paymentMethodsJson, targetId]);
      return res.status(200).json({ success: true, message: 'Filiaal bijgewerkt' });
    } catch (error) {
      console.error('Fout bij bijwerken winkel:', error);
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  if (method === 'DELETE') {
    const { id } = req.query;
    try {
      if (!id) return res.status(400).json({ success: false, error: 'Filiaal-ID ontbreekt.' });

      const [rows] = await db.query('SELECT id, store_name FROM stores WHERE id = ? LIMIT 1', [id]);
      const store = Array.isArray(rows) ? rows[0] : null;
      if (!store) return res.status(404).json({ success: false, error: 'Filiaal niet gevonden.' });

      // Ons Winkeltje is a permanent protected branch and may never be deleted,
      // even when other branches exist.
      if (String(store.id) === PROTECTED_STORE_ID || String(store.store_name || '').trim().toLowerCase() === PROTECTED_STORE_NAME) {
        return res.status(403).json({ success: false, error: 'Ons Winkeltje kan niet worden verwijderd.' });
      }

      await db.query('DELETE FROM stores WHERE id = ?', [id]);
      await db.query('UPDATE users SET store_id = NULL WHERE store_id = ?', [id]);
      return res.status(200).json({ success: true, message: 'Filiaal succesvol verwijderd' });
    } catch (error) {
      console.error('Fout bij verwijderen winkel:', error);
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  res.setHeader('Allow', ['GET', 'POST', 'PUT', 'DELETE']);
  return res.status(405).end(`Method ${method} Not Allowed`);
}
