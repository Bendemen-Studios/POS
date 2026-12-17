import { useState, useEffect, useRef, useMemo } from 'react';

const endpoint = '/api/woocommerce/order-correction';

export default function OrderCorrection({ orderId, products = [], onClose, onSaved }) {
  const [search, setSearch] = useState('');
  const [target, setTarget] = useState(null);
  const [order, setOrder] = useState(null);
  const [lines, setLines] = useState([]);
  const [fees, setFees] = useState([]);
  const [redeemed, setRedeemed] = useState('0');
  const nextRow = useRef(0);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [loading, setLoading] = useState(true);
  const saving = useRef(false);

  useEffect(() => {
    let active = true;
    fetch(endpoint + '?id=' + encodeURIComponent(orderId), { cache: 'no-store' })
      .then(async response => {
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error(data.error || 'Bestelling ophalen mislukt.');
        if (!active) return;
        setOrder(data.order);
        setRedeemed(String(data.order.points_redeemed || 0));
        setFees(data.order.fees.filter(fee => fee.name.toLowerCase() !== 'punten ingewisseld').map(fee => ({ ...fee, total: Number(fee.total).toFixed(2) })));
        setLines(data.order.lines.map(line => ({
          ...line, quantity: String(line.quantity), product_id: String(line.product_id),
          variation_id: String(line.variation_id || 0), total: Number(line.total).toFixed(2)
        })));
      })
      .catch(err => { if (active) setError(err.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [orderId]);

  const choices = useMemo(() => products.flatMap(p => p.type === 'variable'
    ? (p.variations_data || p.variations || []).filter(v => v && typeof v === 'object').map(v => ({ ...v, product_id: p.id, variation_id: v.id, name: p.name + ' — ' + (v.attributes || []).map(a => a.option).join(' / ') }))
    : p.type === 'simple' || !p.type ? [{ ...p, product_id: p.id, variation_id: 0 }] : []), [products]);
  const matches = useMemo(() => target === null ? [] : choices.filter(p => [p.name, p.sku, p.barcode, p.global_unique_id].some(v => String(v || '').toLowerCase().includes(search.trim().toLowerCase()))).slice(0, 40), [choices, search, target]);
  const [pricing, setPricing] = useState(false);
  const priceRequest = useRef(false);
  async function selectProduct(p) {
    if (priceRequest.current) return;
    priceRequest.current = true;
    setPricing(true);
    setError('');
    const selected = target;
    try {
      const response = await fetch(endpoint + '?id=' + encodeURIComponent(orderId) + '&product_id=' + encodeURIComponent(p.product_id) + '&variation_id=' + encodeURIComponent(p.variation_id), { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok || !data.success || !data.product || data.product.unit_price_ex_tax == null || !Number.isFinite(Number(data.product.unit_price_ex_tax))) throw new Error(data.error || 'Standaardprijs ophalen mislukt. Controleer of Core is bijgewerkt.');
      const unit = Number(data.product.unit_price_ex_tax);
      const key = 'new-' + nextRow.current++;
      const row = { id: 0, key, name: p.name, product_id: String(p.product_id), variation_id: String(p.variation_id), quantity: '1', total: unit.toFixed(2), defaultUnitPrice: unit };
      setLines(current => selected === -1 ? [...current, row] : current.map((line, i) => i === selected ? { ...row, quantity: line.quantity, total: (unit * Number(line.quantity)).toFixed(2) } : line));
      setTarget(null); setSearch('');
    } catch (err) { setError(err.message); }
    finally { priceRequest.current = false; setPricing(false); }
  }

  function change(index, field, value) {
    setLines(current => current.map((line, i) => {
      if (i !== index) return line;
      const updated = { ...line, [field]: value };
      if (field === 'total') delete updated.defaultUnitPrice;
      if (field === 'quantity' && line.defaultUnitPrice != null && Number(value) > 0) updated.total = (line.defaultUnitPrice * Number(value)).toFixed(2);
      return updated;
    }));
  }

  async function save(event) {
    event.preventDefault();
    if (saving.current || priceRequest.current || !order) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: order.id, version: order.version, reason, lines: lines.map(line => ({
          id: Number(line.id), product_id: Number(line.product_id), variation_id: Number(line.variation_id),
          quantity: Number(line.quantity), total: line.total.replace(',', '.')
        })), fees: fees.map(fee => ({ id: Number(fee.id), name: fee.name, total: fee.total.replace(',', '.') })), points_redeemed: Number(redeemed) })
      });
      if (response.status >= 500) setUncertain(true);
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || 'Correctie opslaan mislukt.');
      onSaved(data.order, data.overview_refresh_failed === true);
    } catch (err) {
      setError(err.message);
      if (err instanceof SyntaxError || err instanceof TypeError) setUncertain(true);
    } finally { saving.current = false; setBusy(false); }
  }

  return <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-3" role="dialog" aria-modal="true" aria-label="Bestelling corrigeren">
    <div className="bg-white rounded-lg shadow-xl w-full max-w-3xl max-h-[85dvh] overflow-y-auto min-w-0 p-4 sm:p-6">
      <div className="flex items-center justify-between gap-3 mb-4">
        <h2 className="text-lg font-bold">Bestelling #{order?.number || orderId} bewerken</h2>
        <button type="button" disabled={busy} onClick={onClose} className="border rounded px-3 py-1 text-sm">Sluiten</button>
      </div>
      {loading && <p>Bestelling ophalen via Core...</p>}
      {error && <p role="alert" className="bg-red-50 text-red-800 rounded p-3 text-sm mb-3">{error}</p>}
      {uncertain && <p className="bg-amber-50 rounded p-3 text-sm mb-3">Het resultaat is onzeker. De invoer is vergrendeld. Probeer uitsluitend dezelfde correctie opnieuw, of sluit en controleer de bestelling.</p>}
      {order && <form onSubmit={save} className="space-y-4">
        <p className="font-bold">Huidig totaal: {order.currency} {Number(order.total).toFixed(2)}</p>
        <p className="text-sm text-gray-600">Corrigeer de afgeronde verkoop. WooCommerce berekent totaal, btw, voorraad en punten opnieuw. Er wordt geen betaling of terugbetaling via SumUp of de bank uitgevoerd.</p>
        <div className="grid grid-cols-2 gap-2 text-sm bg-gray-50 rounded p-3">
          <div>Oorspronkelijk betaald: {order.currency} {Number(order.original_total === '' || order.original_total == null ? order.total : order.original_total).toFixed(2)}</div>
          <div>Betaalmethode: {order.payment_method_title || order.payment_method}</div>
          <div>Verdiende punten: {order.points_earned}</div>
          <div>Eerder ingewisseld: {order.points_redeemed}</div>
          <div>Klant-ID: {order.customer_id || 'Geen klant'}</div>
        </div>
        <fieldset disabled={busy || uncertain || pricing} className="space-y-3">
          {lines.map((line, index) => <div key={line.id || line.key} className="border rounded p-3 space-y-2">
            <div className="flex justify-between items-center gap-2">
              <strong className="text-sm">{line.name || 'Nieuw artikel'}</strong>
              <button type="button" onClick={() => setLines(current => current.filter((_, i) => i !== index))} className="text-red-700 text-sm">Verwijderen</button>
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <button type="button" className="col-span-2 border rounded p-2 text-left" onClick={() => { setTarget(index); setSearch(''); }}>Product vervangen</button>
              <label>Aantal<input required type="number" min="1" max="10000" step="1" value={line.quantity} onChange={e => change(index, 'quantity', e.target.value)} className="block border rounded p-2 w-full" /></label>
              <label>Regelbedrag excl. btw<input required inputMode="decimal" pattern="[0-9]+([.,][0-9]{1,2})?" value={line.total} onChange={e => change(index, 'total', e.target.value)} className="block border rounded p-2 w-full read-only:bg-gray-100" /></label>
            </div>
          </div>)}
          <button type="button" onClick={() => { setTarget(-1); setSearch(''); }} className="border rounded px-3 py-2 text-sm">+ Artikel zoeken en toevoegen</button>
          {target !== null && <div className="border rounded p-3 space-y-2">
            <label className="block text-sm font-bold">Zoek in POS-catalogus<input autoFocus value={search} onChange={e => setSearch(e.target.value)} placeholder="Naam, SKU of barcode" className="block border rounded p-2 w-full" /></label>
            <button type="button" onClick={() => setTarget(null)} className="text-sm underline">Annuleren</button>
            <div className="max-h-56 overflow-y-auto divide-y">{matches.map(p => <button key={p.product_id + ':' + p.variation_id} type="button" onClick={() => selectProduct(p)} className="block w-full text-left p-2 hover:bg-gray-100">{p.name} {p.sku ? ' (' + p.sku + ')' : ''}</button>)}</div>
            {pricing && <p role="status">Standaardprijs ophalen...</p>}
            {!matches.length && <p className="text-sm">Geen producten gevonden. Synchroniseer zo nodig de catalogus via Voorraad & Variaties.</p>}
            <p className="text-xs">De actuele WooCommerce-prijs excl. btw wordt automatisch ingevuld. Je kunt het bedrag handmatig aanpassen.</p>
          </div>}
          <h3 className="font-bold text-sm">Toeslagen, eigen artikelen en kortingen</h3>
          {fees.map((fee, index) => <div key={fee.id || fee.key} className="flex flex-wrap gap-2 items-end text-xs">
            <label className="flex-1">Omschrijving<input required maxLength={200} value={fee.name} onChange={e => setFees(current => current.map((f, i) => i === index ? { ...f, name: e.target.value } : f))} className="block border rounded p-2 w-full" /></label>
            <label>Bedrag excl. btw<input required inputMode="decimal" pattern="-?[0-9]+([.,][0-9]{1,2})?" value={fee.total} onChange={e => setFees(current => current.map((f, i) => i === index ? { ...f, total: e.target.value } : f))} className="block border rounded p-2 w-28" /></label>
            <button type="button" className="text-red-700 p-2" onClick={() => setFees(current => current.filter((_, i) => i !== index))}>Verwijderen</button>
          </div>)}
          <button type="button" className="border rounded px-3 py-2 text-sm" onClick={() => { const key = 'fee-' + nextRow.current++; setFees(current => [...current, { id: 0, key, name: 'Handmatige Korting', total: '0.00' }]); }}>+ Toeslag of korting toevoegen</button>
          <p className="text-xs text-gray-500">Gebruik een negatief bedrag voor korting.</p>
          <label className="block text-sm font-bold">Ingewisselde punten (100 = €5)<input type="number" min="0" max="1000000" step="1" required disabled={!order.customer_id} value={redeemed} onChange={e => setRedeemed(e.target.value)} className="block border rounded p-2 mt-1 w-full" /></label>
          <p className="text-sm">Puntenkorting: €{(Number(redeemed || 0) * 0.05).toFixed(2)}. Het definitieve totaal en verdiende punten worden bij opslaan op de server berekend.</p>
          <label className="block text-sm font-bold">Reden van correctie<textarea required maxLength={500} value={reason} onChange={e => setReason(e.target.value)} className="block w-full border rounded p-2 mt-1 font-normal" placeholder="Bijvoorbeeld: verkeerd artikel aangeslagen" /></label>
        </fieldset>
        <button disabled={busy || pricing || target !== null || !reason.trim()} type="submit" className="bg-red-600 disabled:opacity-50 text-white rounded px-4 py-2 font-bold text-sm">{busy ? 'Opslaan via Core...' : uncertain ? 'Dezelfde correctie opnieuw proberen' : 'Correctie opslaan'}</button>
      </form>}
    </div>
  </div>;
}
