import {
  MARKERS,
  type NodeChange,
  newRepeat,
  type NodeRole,
  PROGRESS_MARKERS,
  type Repeat,
  repeatKind,
  type RepeatKind,
  type TaskOperation,
  WEEKDAYS,
  withMarker,
} from '@fuda/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { Refused, stillShowing } from './api.ts';
import { Body } from './body.tsx';
import { changed } from './live.ts';
import { dayOf } from './tree.ts';
import { Mark } from './map.tsx';
import { Messages } from './messages.tsx';
import {
  changeRole,
  deleteNode,
  editNode,
  handOver,
  nodeComplaint,
  type NodeDetail,
  operate,
  readNode,
} from './nodes.ts';

const ROLES: [role: NodeRole | null, name: string][] = [
  [null, 'Plain'],
  ['project', 'Project'],
  ['task', 'Task'],
];

const OPERATION_NAMES: Record<TaskOperation, string> = {
  take: 'Take it',
  take_over: 'Take over',
  finish: 'Finish',
  release: 'Release',
  reopen: 'Reopen',
};

/** What the person can do to a task as it is now. The server is what decides. */
export function operationsOn(
  node: Pick<NodeDetail, 'taskState' | 'heldBy'>,
  person: string | null,
): TaskOperation[] {
  switch (node.taskState) {
    case null:
      return [];
    case 'not_started':
      return ['take', 'finish'];
    case 'in_progress':
      return node.heldBy === person ? ['finish', 'release'] : ['take_over', 'finish', 'release'];
    case 'done':
      return ['reopen'];
  }
}

/**
 * How far handing a task over has come. In words that stay true with time,
 * because nothing says when a session that did not come was due.
 */
export function handSaid({
  handState,
  handedAt,
  handError,
}: Pick<NodeDetail, 'handState' | 'handedAt' | 'handError'>): string | null {
  const when =
    handedAt === null
      ? ''
      : ` on ${new Date(handedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
  switch (handState) {
    case null:
      return null;
    case 'asked':
      return `Handed over${when}. No hand runner took it up.`;
    case 'claimed':
      return `Handed over${when}. The hand runner is starting a session.`;
    case 'started':
      return `A session was started on it${when}, and has not taken it.`;
    case 'failed':
      return `No session was started on it${when}: ${handError ?? 'the hand runner did not say why'}`;
  }
}

/**
 * One node, opened: what it says, what it is, and for a task how it stands and
 * what was done on it. Everything on it is changed here; nothing leads away.
 */
export function NodePane({
  id,
  person,
  onNode,
  onItem,
  onClose,
}: {
  id: string;
  person: string | null;
  onNode: (id: string) => void;
  onItem: (id: string) => void;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const loaded = useQuery({ queryKey: ['node', id], queryFn: () => readNode(id) });
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /** Whether it went through, once what is shown has it. */
  const run = async (call: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    try {
      await call();
      setSaid(null);
      return true;
    } catch (error) {
      setSaid(nodeComplaint(error));
      return false;
    } finally {
      await changed(client);
      setBusy(false);
    }
  };

  // Deleted while it was open, here or anywhere else. What was loaded before
  // would look like a node that can still be changed.
  const isGone = loaded.error instanceof Refused && loaded.error.status === 404;

  if (loaded.data === undefined || isGone) {
    return (
      <div className="detail-empty">
        <p>{loaded.isError ? loaded.error.message : 'opening…'}</p>
        <button className="btn" onClick={onClose}>
          close
        </button>
      </div>
    );
  }

  const node = loaded.data;
  const edit = (change: NodeChange) => run(() => editNode(id, change));

  const remove = async () => {
    if (!window.confirm(`Delete “${node.text}” and everything under it? This cannot be undone.`)) return;
    if (await run(() => deleteNode(id))) onClose();
  };

  return (
    <>
      <div className="detail-head">
        <div className="node-head">
          <nav className="crumbs" aria-label="where it is">
            {node.path.map((above) => (
              <button key={above.id} className="crumb" onClick={() => onNode(above.id)}>
                {above.text}
              </button>
            ))}
          </nav>
          <Field
            label="text"
            big
            value={node.text}
            save={(text) => (text === null ? null : edit({ text }))}
          />
          <div className="labels">
            <span className="label" title={new Date(node.addedAt).toLocaleString()}>
              added by {node.addedBy}
            </span>
            {node.changedBy === node.addedBy ? null : (
              <span className="label" title={new Date(node.changedAt).toLocaleString()}>
                changed by {node.changedBy}
              </span>
            )}
          </div>
          {said === null ? null : (
            <p className="complaint" role="alert">
              {said}
            </p>
          )}
          {loaded.isError ? <p className="complaint">{stillShowing}</p> : null}
        </div>
        <button className="btn ghost" onClick={onClose}>
          close
        </button>
      </div>

      <div className="scroll">
        <div className="sections">
          {node.taskState === null ? null : (
            <Part name="task">
              <p className="task-state">
                <span className={`state ${node.taskState}`}>{node.taskState.replace('_', ' ')}</span>
                {node.heldBy === null ? null : (
                  <span> held by {node.heldBy === person ? 'you' : node.heldBy}</span>
                )}
                {node.finishedBy === null ? null : (
                  <span>
                    {' '}
                    finished by {node.finishedBy === person ? 'you' : node.finishedBy}
                    {node.finishedAt === null ? '' : `, ${new Date(node.finishedAt).toLocaleDateString()}`}
                  </span>
                )}
                {node.stalled ? <span className="owed waiting"> stalled</span> : null}
              </p>
              {node.nextStep === null ? null : (
                <p className="next-step">
                  <b>Next:</b> {node.nextStep.text}
                </p>
              )}
              {node.handState === null ? null : (
                <p className={node.handState === 'failed' ? 'complaint' : 'reply-hint'}>{handSaid(node)}</p>
              )}
              <div className="reply-actions">
                {operationsOn(node, person).map((operation, index) => (
                  <button
                    key={operation}
                    className={index === 0 ? 'btn primary' : 'btn'}
                    disabled={busy}
                    onClick={() => void run(() => operate(id, operation))}
                  >
                    {OPERATION_NAMES[operation]}
                  </button>
                ))}
                {node.taskState === 'not_started' ? (
                  <button
                    className="btn"
                    disabled={busy}
                    title="Starts a new session on it, where fuda hand-runner runs"
                    onClick={() => void run(() => handOver(id))}
                  >
                    Hand to a session
                  </button>
                ) : null}
              </div>
              <div className="fields">
                <Field label="due" type="date" value={node.dueOn} save={(dueOn) => edit({ dueOn })} />
                <Field
                  label="planned"
                  type="date"
                  value={node.plannedOn}
                  save={(plannedOn) => edit({ plannedOn })}
                />
                {node.plannedOn === null ? null : (
                  <Field
                    label="at"
                    type="time"
                    value={node.plannedTime}
                    save={(plannedTime) => edit({ plannedTime })}
                  />
                )}
                <Field
                  label="for"
                  placeholder="anybody"
                  value={node.recipient}
                  save={(recipient) => edit({ recipient })}
                />
              </div>
              <Repeats
                repeat={node.repeat}
                date={node.plannedOn ?? node.dueOn ?? dayOf(new Date())}
                disabled={busy}
                save={(repeat) => edit({ repeat })}
              />
              {node.nextRoundId === null ? null : (
                <button className="btn ghost" onClick={() => onNode(node.nextRoundId ?? '')}>
                  its next round
                </button>
              )}
            </Part>
          )}

          <Part name="note">
            <Note key={id} note={node.note} save={(note) => edit({ note })} />
          </Part>

          <Part name="messages">
            <Messages key={id} node={node} disabled={busy} run={run} />
          </Part>

          <Part name="links">
            <ul className="node-links">
              {node.links.map((link, index) => (
                <li key={`${link.url} ${index}`}>
                  <a className="link-out" href={link.url} target="_blank" rel="noreferrer">
                    {link.title ?? link.url} ↗
                  </a>
                  <button
                    className="btn ghost"
                    aria-label={`take ${link.title ?? link.url} away`}
                    disabled={busy}
                    onClick={() => void edit({ links: node.links.filter((_, at) => at !== index) })}
                  >
                    ✕
                  </button>
                </li>
              ))}
            </ul>
            <Field
              key={node.links.length}
              label="add a link"
              type="url"
              value={null}
              placeholder="https://"
              // The links are written as a whole, so a second one sent before the
              // first is back would write over it.
              disabled={busy}
              save={(url) => (url === null ? null : edit({ links: [...node.links, { url }] }))}
            />
          </Part>

          <Part name="what it is">
            <div className="choices" role="group" aria-label="what it is">
              {ROLES.map(([role, name]) => (
                <button
                  key={name}
                  className="btn"
                  aria-pressed={node.role === role}
                  disabled={busy || node.role === role}
                  onClick={() => void run(() => changeRole(id, role))}
                >
                  {name}
                </button>
              ))}
            </div>
            <div className="choices markers" role="group" aria-label="markers">
              {MARKERS.filter(
                // A task's state says these.
                (marker) => node.role !== 'task' || !PROGRESS_MARKERS.some((progress) => progress === marker),
              ).map((marker) => (
                <button
                  key={marker}
                  className="btn icon-btn"
                  aria-pressed={node.markers.includes(marker)}
                  disabled={busy}
                  onClick={() =>
                    void edit({ markers: withMarker(node.markers, marker, !node.markers.includes(marker)) })
                  }
                >
                  <Mark marker={marker} />
                </button>
              ))}
            </div>
            <div className="reply-actions">
              <button className="btn ghost" disabled={busy} onClick={() => void remove()}>
                delete
              </button>
            </div>
          </Part>

          {node.taskState === null ? null : (
            <Part name="what was written on it">
              {node.items.length === 0 ? (
                <p className="reply-hint">No item names this task yet.</p>
              ) : (
                <ul className="history">
                  {node.items.map((item) => (
                    <li key={item.id}>
                      <button className="history-item" onClick={() => onItem(item.id)}>
                        <span>{item.summary}</span>
                        <span className="activity-meta">
                          <span className="from">{item.sender}</span>
                          <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </Part>
          )}
        </div>
      </div>
    </>
  );
}

const REPEAT_NAMES: Record<RepeatKind, string> = {
  day: 'every so many days',
  week: 'every so many weeks',
  month: 'every so many months',
  weekdays: 'on days of the week',
  monthDay: 'on a day of the month',
};
const UNITS = { day: 'days', week: 'weeks', month: 'months' } as const;

/** When a task comes round again. Each choice is saved as it is made, as everything here is. */
function Repeats({
  repeat,
  date,
  disabled,
  save,
}: {
  repeat: Repeat | null;
  /** The day the task is for, which a new interval starts from. */
  date: string;
  disabled: boolean;
  save: (repeat: Repeat | null) => Promise<boolean>;
}) {
  return (
    <div className="fields">
      <label className="node-field">
        repeats
        <select
          className="field"
          disabled={disabled}
          value={repeat === null ? '' : repeatKind(repeat)}
          onChange={(event) => {
            const kind = event.target.value;
            void save(kind === '' ? null : newRepeat(kind as RepeatKind, date));
          }}
        >
          <option value="">never</option>
          {Object.entries(REPEAT_NAMES).map(([kind, name]) => (
            <option key={kind} value={kind}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {repeat !== null && 'every' in repeat ? (
        <Field
          label={`how many ${UNITS[repeat.unit]}`}
          type="number"
          value={String(repeat.every)}
          disabled={disabled}
          save={(every) => (every === null ? null : save({ ...repeat, every: Number(every) }))}
        />
      ) : null}
      {repeat !== null && 'unit' in repeat && repeat.unit === 'month' ? (
        <Field
          label="on day"
          type="number"
          placeholder="its date's"
          value={repeat.anchorDay === undefined ? null : String(repeat.anchorDay)}
          disabled={disabled}
          // Emptied, it is taken from the task's date again.
          save={(day) =>
            save({
              every: repeat.every,
              unit: 'month',
              ...(day === null ? {} : { anchorDay: Number(day) }),
            })
          }
        />
      ) : null}
      {repeat !== null && 'monthDay' in repeat ? (
        <Field
          label="on day"
          type="number"
          value={String(repeat.monthDay)}
          disabled={disabled}
          save={(day) => (day === null ? null : save({ monthDay: Number(day) }))}
        />
      ) : null}
      {repeat !== null && 'weekdays' in repeat ? (
        <span className="choices" role="group" aria-label="days of the week">
          {WEEKDAYS.map((name, index) => {
            const day = index + 1;
            const isOn = repeat.weekdays.includes(day);
            const left = WEEKDAYS.map((_, at) => at + 1).filter((one) =>
              one === day ? !isOn : repeat.weekdays.includes(one),
            );
            return (
              <button
                key={name}
                className="btn"
                aria-pressed={isOn}
                // The last one stays: a task that repeats on no day does not repeat.
                disabled={disabled || left.length === 0}
                onClick={() => void save({ weekdays: left })}
              >
                {name}
              </button>
            );
          })}
        </span>
      ) : null}
    </div>
  );
}

function Part({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="section" role="group" aria-label={name}>
      <div className="section-head">
        <span className="kind">{name}</span>
      </div>
      {children}
    </div>
  );
}

/**
 * One value, saved when it is left or on Enter, given up on Escape. What was
 * typed stays when it could not be saved, and a value that arrives meanwhile
 * does not take it away.
 */
function Field({
  label,
  value,
  save,
  type = 'text',
  placeholder,
  big = false,
  disabled = false,
}: {
  label: string;
  value: string | null;
  /** Null when there is nothing to save: the field goes back to what it was. */
  save: (value: string | null) => Promise<boolean> | null;
  type?: 'text' | 'date' | 'time' | 'url' | 'number';
  placeholder?: string;
  big?: boolean;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);

  const commit = async () => {
    if (draft === null) return;
    const typed = draft.trim();
    const saving = typed === (value ?? '') ? null : save(typed === '' ? null : typed);
    // What was typed while it was being saved is not saved yet, so it stays.
    if (saving === null || (await saving)) setDraft((now) => (now === draft ? null : now));
  };

  return (
    <label className={big ? 'node-field big' : 'node-field'}>
      <span className={big ? 'hidden-label' : ''}>{label}</span>
      <input
        className="field"
        type={type}
        placeholder={placeholder}
        disabled={disabled}
        value={draft ?? value ?? ''}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') void commit();
          if (event.key === 'Escape') setDraft(null);
        }}
      />
    </label>
  );
}

/** Read as markdown, written as text. Only the button saves it: a long note is not left by accident. */
function Note({ note, save }: { note: string | null; save: (note: string | null) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);

  if (draft === null) {
    return (
      <>
        {note === null ? null : <Body text={note} />}
        <div className="reply-actions">
          <button className="btn ghost" onClick={() => setDraft(note ?? '')}>
            {note === null ? 'write a note' : 'edit the note'}
          </button>
        </div>
      </>
    );
  }

  const text = draft.trim();
  return (
    <>
      <textarea
        className="field"
        aria-label="the note"
        rows={8}
        autoFocus
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className="reply-actions">
        <button
          className="btn primary"
          onClick={() =>
            void save(text === '' ? null : text).then(
              // As in a field, what was typed since stays.
              (saved) => saved && setDraft((now) => (now === draft ? null : now)),
            )
          }
        >
          Save the note
        </button>
        <button className="btn" onClick={() => setDraft(null)}>
          Cancel
        </button>
      </div>
    </>
  );
}
