import React, { useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { authHeaders, type SalesClient } from '../shared';
import { RequestThreadPanel } from '../../developer/DeveloperRequestThread';
import { hasMessageThread, hasUnread, showIterationMeeting, unreadCountLabel } from '../../../../lib/admin-comms.js';

/**
 * Meldinger and Iterasjonsmøte on an admin card. The thread panel mounts only after
 * the button is pressed, so a card reads no thread of its own at page load. The
 * unread count comes from the board's existing request list.
 */
export function AdminCardComms({
  client,
  unread,
  onIteration,
  onThreadOpened,
  onThreadLoaded,
}: {
  client: SalesClient;
  unread: number;
  onIteration: () => void;
  /** The thread was opened: the server marks it read, so the badge can clear at once. */
  onThreadOpened?: (clientId: string) => void;
  /** The thread was read: the request list can be refreshed. */
  onThreadLoaded?: (clientId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const showIteration = showIterationMeeting(client);
  const showMessages = hasMessageThread(client);
  const unreadNow = hasUnread(unread);
  if (!showMessages && !showIteration) return null;

  function toggleMessages() {
    if (!open) onThreadOpened?.(client.id);
    setOpen((value) => !value);
  }

  return (
    <div className="space-y-2" data-admin-card-comms>
      <div className="flex flex-wrap items-center gap-2">
        {showMessages ? (
          <button
            type="button"
            onClick={toggleMessages}
            aria-expanded={open}
            data-open-messages
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
          >
            <MessageSquare size={13} />
            Meldinger
            <span
              data-thread-unread={unreadNow ? unread : undefined}
              className={`px-1.5 rounded-full text-[10px] tabular-nums ${unreadNow ? 'bg-[#FF5B00] text-white' : 'bg-black/30 text-gray-400'}`}
            >
              {unreadCountLabel(unread)}
            </span>
          </button>
        ) : null}
        {showIteration ? (
          <button
            type="button"
            onClick={onIteration}
            data-open-iteration
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
          >
            Iterasjonsmøte
          </button>
        ) : null}
      </div>
      {open && showMessages ? (
        <RequestThreadPanel
          salesClientId={client.id}
          makerRunId={String(client.makerRun?.runId || '')}
          authHeaders={authHeaders()}
          allowCommit={false}
          onLoaded={() => onThreadLoaded?.(client.id)}
        />
      ) : null}
    </div>
  );
}
