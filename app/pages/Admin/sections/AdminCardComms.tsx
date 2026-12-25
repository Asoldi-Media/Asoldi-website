import React, { useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { authHeaders, type SalesClient } from '../shared';
import { RequestThreadPanel } from '../../developer/DeveloperRequestThread';
import { hasUnread, showIterationMeeting, unreadCountLabel } from '../../../../lib/admin-comms.js';

/**
 * Meldinger and Iterasjonsmøte on an admin card. The thread panel mounts only after
 * the button is pressed, so a card reads no thread of its own at page load. The
 * unread count comes from the board's existing request list.
 */
export function AdminCardComms({
  client,
  unread,
  onIteration,
}: {
  client: SalesClient;
  unread: number;
  onIteration: () => void;
}) {
  const [open, setOpen] = useState(false);
  const showIteration = showIterationMeeting(client);
  const unreadNow = hasUnread(unread);

  return (
    <div className="space-y-2" data-admin-card-comms>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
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
      {open ? (
        <RequestThreadPanel
          salesClientId={client.id}
          makerRunId={String(client.makerRun?.runId || '')}
          authHeaders={authHeaders()}
          allowCommit={false}
        />
      ) : null}
    </div>
  );
}
