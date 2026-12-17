// Single semantic palette for checkout, recovery, pickup and connection notices.
export const POS_NOTICE_STYLES = {
  warning: { icon: '⚠️', title: 'Waarschuwing', classes: 'bg-yellow-100 border-yellow-400 text-yellow-950' },
  success: { icon: '✅', title: 'Succesvol', classes: 'bg-green-100 border-green-400 text-green-950' },
  error: { icon: '❌', title: 'Foutmelding', classes: 'bg-red-100 border-red-400 text-red-950' },
};

export function noticeType(notice) {
  if (Object.prototype.hasOwnProperty.call(POS_NOTICE_STYLES, notice?.type)) return notice.type;
  // Old checkout objects still use success. An offline save is a warning,
  // even when a payment was successfully saved to the local journal.
  if (/^\s*⚠️?/.test(String(notice?.message || ''))) return 'warning';
  return notice?.success === true ? 'success' : 'error';
}
export function noticeText(value) {
  return String(value || '').replace(/^\s*(?:(?:⚠️?|✅|❌)\s*)+/, '');
}
export function canManagePaidSales(user) {
  return ['admin','super_admin','administrator'].includes(String(user?.role || '').toLowerCase());
}
export function reviewSales(queue) {
  return (Array.isArray(queue) ? queue : []).filter(order => Boolean(order?._posQueueReview));
}
export function reviewId(order) {
  return String(order?.clientOrderId || order?.created_at || '');
}
export function pendingReviewIds(orders, acknowledged) {
  const seen = new Set(acknowledged);
  return [...new Set(orders.map(reviewId).filter(Boolean))].filter(id => !seen.has(id));
}

// A review notification belongs between customers, never inside a sale.
// Background WooCommerce retries are intentionally not a cashier busy state.
export function isSaleReviewBlocked({
  cartCount = 0, customerSelected = false, paymentInProgress = false,
  receiptPrinting = false, pickupInProgress = false, openPopups = []
} = {}) {
  return Boolean(cartCount > 0 || customerSelected || paymentInProgress ||
    receiptPrinting || pickupInProgress || openPopups.some(Boolean));
}
