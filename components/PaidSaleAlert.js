import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { pendingReviewIds, reviewId } from '../lib/pos-notice.mjs';

const ACK_KEY = 'pos_acknowledged_sale_reviews';

export default function PaidSaleAlert({ orders, user, blocked = false }) {
  // Session storage keeps a dismissed notice closed even when the cashier
  // refreshes or visits another POS page. The underlying sale is untouched.
  const [acknowledged, setAcknowledged] = useState(null);
  const [pageActive, setPageActive] = useState(false);
  const [idleReady, setIdleReady] = useState(false);
  const titleId = useId();
  const bodyId = useId();
  const dialogRef = useRef(null);
  const closeRef = useRef(null);
  const reviewIds = [...new Set(orders.map(reviewId).filter(Boolean))];
  const reviewKey = JSON.stringify(reviewIds);
  const newIds = pendingReviewIds(orders, acknowledged || []);
  const newOrders = orders.filter(order => newIds.includes(reviewId(order)));
  const eligible = acknowledged !== null && newOrders.length > 0 && !blocked && pageActive;
  const open = eligible && idleReady;

  useEffect(() => {
    const update = () => setPageActive(!document.hidden && document.hasFocus());
    update();
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  // Let the receipt/payment dialog finish closing and any next customer
  // interaction begin before opening a pending review. Cancel on every
  // busy transition; acknowledgment is only changed by an actual dismissal.
  useEffect(() => {
    setIdleReady(false);
    if (!eligible) return;
    const timer = setTimeout(() => setIdleReady(true), 750);
    return () => clearTimeout(timer);
  }, [eligible]);


  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(ACK_KEY) || '[]');
      setAcknowledged(Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : []);
    } catch { setAcknowledged([]); }
  }, []);

  useEffect(() => {
    if (acknowledged === null) return;
    try { sessionStorage.setItem(ACK_KEY, JSON.stringify(acknowledged)); } catch {}
  }, [acknowledged]);

  // A renewed failure after a manager's retry must be able to alert again.
  // Acknowledgment only dismisses this dialog, never the paid sale or review.
  useEffect(() => {
    const active = new Set(JSON.parse(reviewKey));
    setAcknowledged(prev => {
      if (prev === null) return prev;
      const remaining = prev.filter(id => active.has(id));
      return remaining.length === prev.length ? prev : remaining;
    });
  }, [reviewKey, acknowledged === null]);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (previous?.isConnected && typeof previous.focus === 'function') previous.focus();
    };
  }, [open]);

  const dismiss = () => {
    const next = [...new Set([...(acknowledged || []), ...newIds])];
    // Persist before navigation unmounts the cashier page.
    try { sessionStorage.setItem(ACK_KEY, JSON.stringify(next)); } catch {}
    setAcknowledged(next);
  };
  const handleKeyDown = event => {
    if (event.key === 'Escape') { event.preventDefault(); dismiss(); return; }
    if (event.key !== 'Tab') return;
    const focusable = [...(dialogRef.current?.querySelectorAll('button:not([disabled]), a[href]') || [])];
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  };
  if (!open) return null;
  return <div className="fixed inset-0 z-[110] bg-black/60 flex items-center justify-center p-4">
      <div role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={bodyId}
        ref={dialogRef} onKeyDown={handleKeyDown} className="w-full max-w-md max-h-[85vh] overflow-y-auto rounded-xl border-2 border-red-500 bg-red-50 text-red-950 shadow-2xl p-5 space-y-4">
        <h2 id={titleId} className="text-xl font-black flex items-center gap-2"><span aria-hidden="true">❌</span> Bestelling niet verwerkt</h2>
        <div id={bodyId} className="space-y-2 text-sm">
          <p>De betaalde bestelling kon niet worden verwerkt of moet worden gecontroleerd.</p>
          <p className="font-bold text-base">Roep of bel een Manager of de Technische Dienst met de juiste adminrechten.</p>
          <p>De bestelling blijft bewaard. <strong>Betaal niet opnieuw.</strong> De bevoegde medewerker kan in Admin → Bestelherstel de artikelen, fout en herstelopties bekijken.</p>
          {newOrders.some(order => !order._posQueueRegistered) && <p>Een bestelling die de server nog niet heeft bereikt, is alleen op dit apparaat zichtbaar. Laat de bevoegde medewerker hier meekijken en wis geen browsergegevens.</p>}
        </div>
        <div className="bg-white rounded-lg border border-red-200 p-3 max-h-40 overflow-y-auto text-xs space-y-2">
          {newOrders.map((order,index) => <div key={reviewId(order) || index} className="break-all">
            <strong>POS-ID:</strong> {reviewId(order) || 'Onbekend'}
            <div className="break-words">{order._posQueueReview}</div>
          </div>)}
        </div>
        <div className="space-y-2">
          <Link href={{pathname:'/bestelherstel',query:{order:reviewId(newOrders[0])}}} onClick={dismiss} className="block text-center bg-red-700 hover:bg-red-800 text-white px-3 py-3 rounded-lg font-bold text-sm">Open Bestelherstel – beheerder aanmelden</Link>
          <button ref={closeRef} type="button" onClick={dismiss} className="block w-full border border-red-700 bg-white hover:bg-red-100 rounded-lg p-3 font-bold text-sm">Begrepen – verder met de kassa</button>
          <p className="text-xs">De melding verdwijnt na sluiten. De bestelling blijft beschikbaar in Bestelherstel.</p>
        </div>
      </div>
    </div>;
}
