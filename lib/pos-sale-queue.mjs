// Paid checkout outbox shared by the till and its background synchronizer.
export const SALE_QUEUE_KEY = 'pos_offline_orders';
export const SALE_JOURNAL_KEY = 'pos_pending_checkout';

export function readSaleQueue(storage) {
  const raw = storage.getItem(SALE_QUEUE_KEY);
  if (raw === null) return [];
  const queue = JSON.parse(raw);
  if (!Array.isArray(queue) || queue.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw new Error('Lokale bestelwachtrij is ongeldig. Wis deze niet; vraag de manager om hulp.');
  }
  return queue;
}
export function readSaleJournal(storage) {
  const raw = storage.getItem(SALE_JOURNAL_KEY);
  if (raw === null) return null;
  const journal = JSON.parse(raw);
  if (!journal?.clientOrderId || !journal.orderPayload || !Array.isArray(journal.orderPayload.orderItems)) {
    throw new Error('Onvolledige lokale betaalregistratie. Vraag de manager om hulp.');
  }
  return journal;
}

export function saleKey(order) {
  return String(order.clientOrderId || order.created_at ||
    `pos-${order.storeId || 1}-${order.cashierId || 1}-${JSON.stringify(order)}`).slice(0, 128);
}
export function saleFingerprint(payload) {
  const { created_at, clientOrderId, _posQueueReview, _posQueueAttempts, _posQueueNextAt, _posQueueRegistered, _posQueueState, ...business } = payload || {};
  return JSON.stringify(business);
}

// Web Locks are supported by the current Chromium PWA. Keep each storage
// transaction short: never hold this lock while awaiting a network request.
export function withSaleQueueLock(locks, callback) {
  return locks?.request ? locks.request('bdmpos-sale-storage-v1', callback) : Promise.resolve().then(callback);
}

export async function beginSaleJournal(storage, locks, journal) {
  return withSaleQueueLock(locks, () => {
    const current = readSaleJournal(storage);
    if (current && current.clientOrderId !== journal.clientOrderId) {
      throw new Error('Er staat nog een betaalregistratie open. Betaal niet opnieuw.');
    }
    // Read the outbox before accepting payment: never replace corrupt data
    // with an empty list. This also catches inaccessible local storage.
    readSaleQueue(storage);
    storage.setItem(SALE_JOURNAL_KEY, JSON.stringify(journal));
  });
}

export async function confirmAndQueueSale(storage, locks, journal) {
  return withSaleQueueLock(locks, () => {
    const current = readSaleJournal(storage);
    if (current && current.clientOrderId !== journal.clientOrderId) {
      throw new Error('Er is een andere betaalregistratie geopend. Vraag de manager om hulp.');
    }
    const confirmed = { ...journal, paymentState: 'confirmed' };
    // Persist confirmation first. If the next write fails, a reload can
    // recover this paid sale without charging the customer a second time.
    storage.setItem(SALE_JOURNAL_KEY, JSON.stringify(confirmed));
    const queue = readSaleQueue(storage);
    if (!queue.some(order => saleKey(order) === confirmed.clientOrderId)) {
      queue.push({ ...confirmed.orderPayload, clientOrderId: confirmed.clientOrderId });
      storage.setItem(SALE_QUEUE_KEY, JSON.stringify(queue));
    }
    // Remove the previous basket only after the paid sale is safely queued.
    // On recovery a different basket may already exist; do not delete it.
    const rawCart = storage.getItem('pos_cart');
    const sameCart = rawCart === null || rawCart === JSON.stringify(confirmed.orderPayload.orderItems);
    if (sameCart) {
      storage.removeItem('pos_cart');
      storage.removeItem('pos_selected_customer');
    }
    storage.removeItem(SALE_JOURNAL_KEY);
    return { queue, sameCart };
  });
}

export async function discardUnpaidJournal(storage, locks, id) {
  return withSaleQueueLock(locks, () => {
    const journal = readSaleJournal(storage);
    if (journal?.clientOrderId === id && journal.paymentState === 'awaiting_sumup') {
      storage.removeItem(SALE_JOURNAL_KEY);
    }
  });
}

export async function prepareQueuedSales(storage, locks) {
  return withSaleQueueLock(locks, () => {
    const queue = readSaleQueue(storage);
    // Persist a stable identifier before the first POST for legacy entries.
    // All subsequent retry attempts must reuse it.
    let changed = false;
    const updated = queue.map(order => {
      if (order.clientOrderId) return order;
      changed = true;
      return { ...order, clientOrderId: saleKey(order) };
    });
    if (changed) storage.setItem(SALE_QUEUE_KEY, JSON.stringify(updated));
    return updated;
  });
}

export async function settleQueuedSale(storage, locks, id, result) {
  return withSaleQueueLock(locks, () => {
    const queue = readSaleQueue(storage);
    const updated = result.confirmed || result.archived
      ? queue.filter(order => saleKey(order) !== id)
      : queue.map(order => saleKey(order) === id
        ? { ...order, _posQueueReview: result.review || undefined,
            _posQueueAttempts: result.attempts ?? order._posQueueAttempts,
            _posQueueNextAt: result.nextAt ?? order._posQueueNextAt,
            _posQueueRegistered: result.registered ?? order._posQueueRegistered,
            _posQueueState: result.state ?? order._posQueueState }
        : order);
    // Never reinsert an already-acknowledged order after another tab removes it.
    if (JSON.stringify(queue) !== JSON.stringify(updated)) {
      storage.setItem(SALE_QUEUE_KEY, JSON.stringify(updated));
      // Only a confirmed WooCommerce order is a synchronization success.
      // An administrator archive removes the local copy, but is not a sale.
      if (result.confirmed && !result.archived && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('pos:sale-confirmed'));
      }
    }
    return updated;
  });
}

// The same immutable paid sale is registered/polled until the server confirms
// the WooCommerce order. Local retry metadata must never change its identity.
export function saleForRegistration(order) {
  const {_posQueueReview,_posQueueAttempts,_posQueueNextAt,_posQueueRegistered,_posQueueState,...sale}=order;
  return {sale:{...sale,clientOrderId:saleKey(order)},localReview:_posQueueReview&&!_posQueueRegistered?_posQueueReview:undefined};
}
export function localRegistrationFailure(order,error,now=Date.now()) {
  const attempts=Number(order._posQueueAttempts||0)+1;
  return { attempts, nextAt:now+[5000,15000,30000,60000,60000][Math.min(attempts-1,4)],
    review:attempts>=5?'POS-serverregistratie niet bevestigd: '+String(error||'Onbekende fout').slice(0,500):order._posQueueReview,
    state:'registering' };
}
