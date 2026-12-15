import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { listActivity, readItem, stillShowing, type ActivityLine } from './api.ts';
import { arrived } from './activity.ts';

/** How many of the newest lines the region keeps. */
const linesShown = 100;

/** How long a toast stays before it passes. */
const toastMs = 6000;

/** How many toasts may be up at once; a toast is a passing notice, not a second list. */
const toastsShown = 3;

/**
 * The third region: what agents have been doing, newest first, kept so it can
 * be looked back at.
 *
 * A line that arrives while the screen is open also passes as a toast — the
 * toast is the announcement and the region is the record. Loading history
 * announces nothing: `arrived` gives none on the first load.
 */
export function Activity({ onOpen }: { onOpen: (id: string) => void }) {
  const lines = useQuery({ queryKey: ['activity'], queryFn: () => listActivity(linesShown) });
  const held = useRef<ActivityLine[] | undefined>(undefined);
  const [toasts, setToasts] = useState<ActivityLine[]>([]);

  useEffect(() => {
    if (lines.data === undefined) return;

    const fresh = arrived(held.current, lines.data);
    held.current = lines.data;

    if (fresh.length > 0) setToasts((current) => [...current, ...fresh].slice(-toastsShown));
  }, [lines.data]);

  const dismiss = useCallback((id: string) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  // Mounted before the first toast — and before the first load answers — so
  // the live region announces what arrives; pointer-events none so the empty
  // box never eats a click.
  const announcements = (
    <div className="toasts" aria-live="polite">
      {toasts.map((line) => (
        <Toast key={line.id} line={line} dismiss={dismiss} />
      ))}
    </div>
  );

  // A failed refetch keeps what was already shown rather than replacing it.
  if (lines.data === undefined) {
    return (
      <>
        {announcements}
        <p className="empty">{lines.isError ? lines.error.message : 'asking fuda…'}</p>
      </>
    );
  }

  return (
    <>
      {lines.isError ? <p className="complaint">{stillShowing}</p> : null}
      {announcements}
      {lines.data.length === 0 ? (
        <p className="empty">Nothing has been written yet.</p>
      ) : (
        <ul className="activity-lines">
          {lines.data.map((line) => (
            <ActivityRow key={line.id} line={line} onOpen={onOpen} />
          ))}
        </ul>
      )}
    </>
  );
}

/** One arrival, shown until it passes. */
function Toast({ line, dismiss }: { line: ActivityLine; dismiss: (id: string) => void }) {
  useEffect(() => {
    const timer = setTimeout(() => dismiss(line.id), toastMs);

    return () => clearTimeout(timer);
  }, [dismiss, line.id]);

  return (
    <p className="toast">
      <span className="toast-text">
        <span className="from">{line.sender}</span> {line.text}
      </span>
    </p>
  );
}

function ActivityRow({ line, onOpen }: { line: ActivityLine; onOpen: (id: string) => void }) {
  return (
    <li className="activity-line">
      <span className="activity-text">{line.text}</span>
      <span className="activity-meta">
        <span className="from">{line.sender}</span>
        <time dateTime={line.writtenAt}>{new Date(line.writtenAt).toLocaleString()}</time>
        {line.itemId === null ? null : <ItemLink itemId={line.itemId} onOpen={onOpen} />}
      </span>
    </li>
  );
}

/**
 * The item a line advances, named well enough to be recognised. The line
 * carries only the id, so the name is fetched — and the fetch is the item
 * query the detail pane shares, so opening it costs nothing extra. Nothing
 * is offered while the name is on its way; a failed fetch still leaves a
 * button that opens the item.
 */
function ItemLink({ itemId, onOpen }: { itemId: string; onOpen: (id: string) => void }) {
  const item = useQuery({ queryKey: ['item', itemId], queryFn: () => readItem(itemId) });

  if (item.isPending) return null;

  return (
    <button className="btn ghost activity-link" onClick={() => onOpen(itemId)}>
      {item.data?.summary ?? 'the item'}
    </button>
  );
}
