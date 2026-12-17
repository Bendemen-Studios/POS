// Internal POS display reference only. Never use as an order ID: purchases
// in the same minute intentionally have the same human-readable reference.
const formatter = new Intl.DateTimeFormat('nl-NL', {
  timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

function metaValue(order, key) {
  return Array.isArray(order?.meta_data)
    ? order.meta_data.find(meta => meta?.key === key)?.value
    : undefined;
}

function present(value) {
  return value !== undefined && value !== null && String(value).trim() !== '' && String(value) !== '0';
}

function marked(value) {
  return ['true', 'yes', '1'].includes(String(value).toLowerCase());
}

export function isPosPurchase(order) {
  return marked(metaValue(order, '_pos_direct_checkout')) ||
    marked(metaValue(order, '_pos_offline_synced')) ||
    marked(metaValue(order, '_created_via_bendemen_pos')) ||
    (present(metaValue(order, '_pos_store_id')) &&
      (present(metaValue(order, '_pos_cashier_id')) || present(metaValue(order, '_pos_payment_type')))) ||
    ['pos', 'bendemen-pos', 'bdmpos'].includes(String(order?.created_via || '').toLowerCase());
}

function dateParts(value, utcIfNoOffset = false) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(raw);
  if (!match) return null;
  const [, year, month, day, hour, minute, second = '00', zone] = match;
  const check = new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second));
  if (check.getUTCFullYear() !== +year || check.getUTCMonth() !== +month - 1 ||
      check.getUTCDate() !== +day || check.getUTCHours() !== +hour ||
      check.getUTCMinutes() !== +minute || check.getUTCSeconds() !== +second) return null;
  if (!zone && !utcIfNoOffset) {
    // WooCommerce's date_created without offset is the shop's local date.
    return { year, month, day, hour, minute };
  }
  const instant = new Date(raw.replace(' ', 'T') + (!zone && utcIfNoOffset ? 'Z' : ''));
  if (!Number.isFinite(instant.getTime())) return null;
  return Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
}

export function getPosPurchaseReference(order) {
  if (!isPosPurchase(order)) return null;
  // Offline synchronization can happen days later: always prefer the
  // original checkout timestamp, not WooCommerce's synchronization time.
  const parts = dateParts(metaValue(order, '_pos_original_created_at')) ||
    dateParts(metaValue(order, '_pos_created_at')) ||
    dateParts(order?.date_created_gmt, true) ||
    dateParts(order?.date_created);
  if (!parts) return null;
  return 'AANKOOP-' + parts.day + '-' + parts.month + '-' + parts.year + '-' + parts.hour + ':' + parts.minute;
}
