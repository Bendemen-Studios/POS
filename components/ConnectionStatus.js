import { useSyncExternalStore } from 'react';
import { getPosConnectionSnapshot, getPosConnectionServerSnapshot, subscribePosConnection } from '../lib/pos-connection.mjs';

export function usePosConnection() {
  return useSyncExternalStore(subscribePosConnection, getPosConnectionSnapshot, getPosConnectionServerSnapshot);
}

export default function ConnectionStatus({ dark = false }) {
  const { status, reason } = usePosConnection();
  const description = status === 'online' ? 'SERVER ONLINE' : status === 'offline' ? 'OFFLINE KASSA' : 'VERBINDING CONTROLEREN...';
  const colors = status === 'online' ? 'bg-green-600 text-white' : status === 'offline' ? 'bg-yellow-400 text-black' : dark ? 'bg-gray-700 text-gray-100' : 'bg-gray-200 text-gray-700';
  const title = reason === 'network' ? 'Geen netwerkverbinding' : reason === 'database' ? 'POS-database niet bereikbaar' : reason === 'timeout' ? 'POS-server reageert te laat' : description;
  return <span role="status" aria-live="polite" title={title} className={`inline-flex items-center gap-1.5 whitespace-nowrap text-[10px] font-bold px-2 py-1 rounded ${colors}`}><span aria-hidden="true">{status === 'online' ? '✅' : status === 'offline' ? '⚠️' : '⏳'}</span>{description}</span>;
}
