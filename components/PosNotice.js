import { useEffect } from 'react';
import { POS_NOTICE_STYLES, noticeType, noticeText, noticeDismissDelay } from '../lib/pos-notice.mjs';

export default function PosNotice({ type = 'warning', title, children, onDismiss, className = '', announce = true }) {
  const style = POS_NOTICE_STYLES[type] || POS_NOTICE_STYLES.warning;
  return <div role={announce ? (type === 'error' ? 'alert' : 'status') : undefined}
    style={style.solid}
    className={'rounded-lg border border-l-4 px-3 py-3 flex items-start gap-2 text-sm leading-snug break-words ' + style.classes + ' ' + className}>
    <span aria-hidden="true" className="shrink-0 text-lg leading-6">{style.icon}</span>
    <div className="flex-1 min-w-0">
      <div className="font-bold">{title || style.title}</div>
      <div>{children}</div>
    </div>
    {onDismiss && <button type="button" aria-label="Melding sluiten" onClick={onDismiss}
      className="shrink-0 p-1 -mt-1 text-xl leading-none rounded hover:bg-black/10 focus-visible:outline focus-visible:outline-2">×</button>}
  </div>;
}

export function PosToast({ notice, onDismiss, placement = 'top' }) {
  const type = noticeType(notice);
  useEffect(() => {
    const delay = noticeDismissDelay(notice);
    if (delay === null || typeof onDismiss !== 'function') return;
    const timer = setTimeout(onDismiss, delay);
    return () => clearTimeout(timer);
  }, [notice, type, onDismiss]);
  if (!notice?.message) return null;
  return <div className={'fixed left-3 right-3 z-[100] mx-auto max-w-lg pointer-events-none ' + (placement === 'bottom' ? 'bottom-3' : 'top-3')}>
    <PosNotice type={type} title={notice.title} onDismiss={onDismiss} className="shadow-xl pointer-events-auto">
      {noticeText(notice.message)}
    </PosNotice>
  </div>;
}
