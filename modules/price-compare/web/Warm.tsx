import { useEffect } from 'react';
import { api } from './sdk';

// Drawn (as nothing) in the Shop tab: opening Shop, which is where the app lands after signing in, asks the server for a quick check. The server reads
// prices and deals again only for branches that are due (24 hours by default) and does nothing otherwise, so this is cheap. Once per list per half hour here.
const last = new Map<number, number>();
const EVERY = 30 * 60_000;

export default function Warm({ listId }: { listId: number }) {
  useEffect(() => {
    if (Date.now() - (last.get(listId) ?? 0) < EVERY) return;
    last.set(listId, Date.now());
    api(`/lists/${listId}/prices/warm`, { method: 'POST', body: {} }).catch(() => { /* a background check: nothing to tell the person if it fails */ });
  }, [listId]);
  return null;
}
