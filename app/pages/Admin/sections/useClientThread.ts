import { useEffect, useRef, useState } from 'react';
import { authHeaders } from '../shared';
import { fetchThread, type ThreadMessage } from '../../developer/DeveloperRequestThread';
import { createThreadReader, visibleThreadState } from '../../../../lib/admin-comms.js';

type ReaderState = { key: string; messages: ThreadMessage[]; loading: boolean; error: string };

const EMPTY = (key: string, loading = false): ReaderState => ({ key, messages: [], loading, error: '' });

/**
 * Reads one client's request thread through the route the thread panel uses. Reading a
 * thread as admin marks it read, so nothing is read until `enabled` is true (the person
 * asked for it). The list is cleared when it is disabled or the client changes, a final
 * error stops the timer, and the timer skips hidden pages.
 */
export function useClientThread(salesClientId: string, enabled = false, onLoaded?: () => void) {
  const [state, setState] = useState<ReaderState>(EMPTY(''));
  const loadedRef = useRef(onLoaded);
  loadedRef.current = onLoaded;

  useEffect(() => {
    setState(EMPTY(salesClientId, enabled && Boolean(salesClientId)));
    if (!enabled || !salesClientId) return undefined;
    const reader = createThreadReader({
      salesClientId,
      fetchThread: (id: string) => fetchThread(id, authHeaders()),
      onChange: (next: { messages: ThreadMessage[]; loading: boolean; error: string }) => {
        setState({ key: salesClientId, messages: next.messages, loading: next.loading, error: next.error });
      },
      onLoaded: () => loadedRef.current?.(),
      isVisible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
      setTimer: (fn: () => void, ms: number) => window.setInterval(fn, ms),
      clearTimer: (id: number) => window.clearInterval(id),
    });
    reader.start();
    return () => reader.stop();
  }, [salesClientId, enabled]);

  return visibleThreadState(state, { salesClientId, enabled }) as { messages: ThreadMessage[]; loading: boolean; error: string };
}
