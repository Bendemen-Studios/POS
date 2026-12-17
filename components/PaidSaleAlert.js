import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import PosNotice from './PosNotice';
import { canManagePaidSales, pendingReviewIds, reviewId } from '../lib/pos-notice.mjs';

export default function PaidSaleAlert({ orders, user, blocked = false }) {
  const [acknowledged, setAcknowledged] = useState([]);
  const titleId = useId();
  const bodyId = useId();
  const dialogRef = useRef(null);
  const closeRef = useRef(null);
  const reviewIds = [...new Set(orders.map(reviewId).filter(Boolean))];
  const reviewKey = JSON.stringify(reviewIds);
  const newIds = pendingReviewIds(orders, acknowledged);
  const open = orders.length > 0 && newIds.length > 0 && !blocked;
  const canManage = canManagePaidSales(user);

  // A renewed failure after a manager's retry must be able to alert again.
  // Acknowledgment only dismisses this dialog, never the paid sale or review.
  useEffect(() => {
    const active = new Set(JSON.parse(reviewKey));
    setAcknowledged(prev => {
      const remaining = prev.filter(id => active.has(id));
      return remaining.length === prev.length ? prev : remaining;
    });
  }, [reviewKey]);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (previous?.isConnected && typeof previous.focus === 'function') previous.focus();
    };
  }, [open]);

  useEffect(() => {
    const reopen = () => setAcknowledged([]);
    window.addEventListener('pos:show-sale-review', reopen);
    return () => window.removeEventListener('pos:show-sale-review', reopen);
  }, []);

  const dismiss = () => setAcknowledged(prev => [...new Set([...prev, ...reviewIds])]);
  const handleKeyDown = event => {
    if (event.key === 'Escape') { event.preventDefault(); dismiss(); return; }
    if (event.key !== 'Tab') return;
    const focusable = [...(dialogRef.current?.querySelectorAll('button:not([disabled]), a[href]') || [])];
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  };
  if (!orders.length) return null;
  return <>
    <div className="sticky top-0 z-20 px-3 py-2 bg-gray-100">
      <PosNotice type="error" title={orders.length + ' betaalde bestelling(en) ter controle'} announce={!open}>
        <p>Roep of bel een Manager of de Technische Dienst met de juiste adminrechten. Betaal de bestelling niet opnieuw.</p>
        <div className="mt-2 flex flex-wrap gap-3 items-center">
          <button type="button" disabled={blocked} className="font-bold underline disabled:opacity-50" onClick={() => setAcknowledged([])}>Bekijk foutmelding</button>
          {canManage && !blocked && <Link href="/admin?tab=paid-sales" className="font-bold underline">Admin → Bestelherstel</Link>}
        </div>
      </PosNotice>
    </div>
    {open && <div className="fixed inset-0 z-[110] bg-black/60 flex items-center justify-center p-4">
      <div role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={bodyId}
        ref={dialogRef} onKeyDown={handleKeyDown} className="w-full max-w-md max-h-[85vh] overflow-y-auto rounded-xl border-2 border-red-500 bg-red-50 text-red-950 shadow-2xl p-5 space-y-4">
        <h2 id={titleId} className="text-xl font-black flex items-center gap-2"><span aria-hidden="true">❌</span> Bestelling niet verwerkt</h2>
        <div id={bodyId} className="space-y-2 text-sm">
          <p>De betaalde bestelling kon niet worden verwerkt of moet worden gecontroleerd.</p>
          <p className="font-bold text-base">Roep of bel een Manager of de Technische Dienst met de juiste adminrechten.</p>
          <p>De bestelling blijft bewaard. <strong>Betaal niet opnieuw.</strong> De bevoegde medewerker kan in Admin → Bestelherstel de artikelen, fout en herstelopties bekijken.</p>
          {orders.some(order => !order._posQueueRegistered) && <p>Een bestelling die de server nog niet heeft bereikt, is alleen op dit apparaat zichtbaar. Laat de bevoegde medewerker hier meekijken en wis geen browsergegevens.</p>}
        </div>
        <div className="bg-white rounded-lg border border-red-200 p-3 max-h-40 overflow-y-auto text-xs space-y-2">
          {orders.map((order,index) => <div key={reviewId(order) || index} className="break-all">
            <strong>POS-ID:</strong> {reviewId(order) || 'Onbekend'}
            <div className="break-words">{order._posQueueReview}</div>
          </div>)}
        </div>
        <div className="space-y-2">
          {canManage && <Link href="/admin?tab=paid-sales" className="block text-center bg-red-700 hover:bg-red-800 text-white px-3 py-3 rounded-lg font-bold text-sm">Open Bestelherstel</Link>}
          <button ref={closeRef} type="button" onClick={dismiss} className="block w-full border border-red-700 bg-white hover:bg-red-100 rounded-lg p-3 font-bold text-sm">Begrepen – verder met de kassa</button>
          <p className="text-xs">De rode waarschuwing blijft zichtbaar tot de bestelling niet meer ter controle staat.</p>
        </div>
      </div>
    </div>}
  </>;
}
