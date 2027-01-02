import { useQuery } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { closeItem } from './api.ts';
import { Body } from './body.tsx';
import { likelyRecipient, listRecipients, type Message, standing, writeMessage } from './messages.ts';
import type { NodeDetail } from './nodes.ts';

/** Listening starts and stops without a change to tell of, so it is asked for while it is shown. */
const LISTENING_EVERY_MS = 15_000;

/**
 * What the person wrote to agents from this node, what came back, and the place
 * to write the next one. An agent that listens has it at once; the others read
 * it the next time they ask for work.
 */
export function Messages({
  node,
  disabled,
  run,
}: {
  node: NodeDetail;
  disabled: boolean;
  /** Whether it went through, once what is shown has it. */
  run: (call: () => Promise<unknown>) => Promise<boolean>;
}) {
  const loaded = useQuery({
    queryKey: ['recipients'],
    queryFn: listRecipients,
    refetchInterval: LISTENING_EVERY_MS,
  });
  const [draft, setDraft] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);

  const recipients = loaded.data ?? [];
  // One that is gone from the list cannot be written to any more, and who else
  // to write to instead is not for the screen to say.
  const recipient =
    chosen === null
      ? likelyRecipient(node, recipients)
      : recipients.some(({ sender }) => sender === chosen)
        ? chosen
        : '';
  const text = draft.trim();

  const write = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => writeMessage({ nodeId: node.id, recipient, text }))) {
      // What was typed while it was being sent is not sent yet, so it stays.
      setDraft((now) => (now === draft ? '' : now));
    }
  };

  return (
    <>
      {node.messages.length === 0 ? null : (
        <ul className="history" aria-label="messages">
          {node.messages.map((message) => (
            <Written
              key={message.itemId}
              message={message}
              disabled={disabled}
              takeBack={() => void run(() => closeItem(message.itemId))}
            />
          ))}
        </ul>
      )}
      {recipients.length === 0 ? (
        <p className="reply-hint">
          {loaded.isError
            ? 'Who can be written to could not be read from fuda.'
            : 'Nobody to write to yet. An agent is here once it has written to fuda.'}
        </p>
      ) : (
        <form onSubmit={(event) => void write(event)}>
          <textarea
            className="field"
            aria-label="a message"
            placeholder="write to an agent about this"
            rows={3}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              // Settled once it is written to: who listens may change meanwhile.
              if (recipient !== '') setChosen(recipient);
            }}
          />
          <div className="reply-actions">
            <label className="node-field">
              <span>to</span>
              <select className="field" value={recipient} onChange={(event) => setChosen(event.target.value)}>
                {recipient === '' ? <option value="">choose who</option> : null}
                {recipients.map(({ sender, listening }) => (
                  <option key={sender} value={sender}>
                    {sender}
                    {listening ? ', listening' : ''}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn primary" disabled={disabled || text === '' || recipient === ''}>
              Send
            </button>
          </div>
        </form>
      )}
    </>
  );
}

function Written({
  message,
  disabled,
  takeBack,
}: {
  message: Message;
  disabled: boolean;
  takeBack: () => void;
}) {
  const stands = standing(message);

  return (
    <li className="message">
      <Body text={message.text} />
      <p className="activity-meta">
        <span className="from">to {message.recipient}</span>
        <time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleString()}</time>
        {stands === null ? null : <span>{stands}</span>}
        {stands === null || message.closedAt !== null ? null : (
          <button className="btn ghost" disabled={disabled} onClick={takeBack}>
            Take it back
          </button>
        )}
      </p>
      {message.reply?.text === undefined ? null : (
        <div className="message-reply">
          <Body text={message.reply.text} />
        </div>
      )}
    </li>
  );
}
