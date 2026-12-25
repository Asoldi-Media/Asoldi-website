import { useEffect, useRef, useState } from 'react';
import { authHeaders } from '../shared';
import { fetchThread, type ThreadMessage } from '../../developer/DeveloperRequestThread';

// Same pace as the board's own request list.
const REFRESH_MS = 30_000;

/**
 * Reads one client's request thread through the route the thread panel uses.
 * Nothing is read while `enabled` is false, and the timer stops with it.
 */
export function useClientThread(salesClientId: string, enabled = true) {
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const idRef = useRef(salesClientId);
  idRef.current = salesClientId;

  useEffect(() => {
    if (!enabled || !salesClientId) return undefined;
    let active = true;
    async function read(first: boolean) {
      if (first) setLoading(true);
      try {
        const next = await fetchThread(salesClientId, authHeaders());
        if (!active || idRef.current !== salesClientId) return;
        setMessages(Array.isArray(next?.messages) ? next.messages : []);
        setError('');
      } catch (err) {
        if (active && first) setError(err instanceof Error ? err.message : 'Kunne ikke laste meldingene.');
      } finally {
        if (active && first) setLoading(false);
      }
    }
    void read(true);
    const timer = window.setInterval(() => {
      void read(false);
    }, REFRESH_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [salesClientId, enabled]);

  return { messages, loading, error };
}
