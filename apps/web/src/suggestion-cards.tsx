import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Body } from './body.tsx';
import { Icon } from './icons.tsx';
import { nodeComplaint } from './nodes.ts';
import { adopt, reject, rewritable, rewritten, type Suggestion } from './suggestions.ts';
import { type Branch, EVERYTHING, pathTo } from './tree.ts';

/** The card of a suggestion, which its place on the map leads to. */
export const cardId = (id: string) => `suggestion-${id}`;

/**
 * What agents suggest, above the map and only while something waits. Each is a
 * change the person adopts, rewrites or rejects; the map shows where it is.
 */
export function Suggestions({
  waiting,
  tree,
  onNode,
  onAdopted,
  onDone,
}: {
  waiting: readonly Suggestion[];
  /** The whole tree, whatever the map is narrowed to. */
  tree: Branch;
  onNode: (id: string) => void;
  /** With the node an adoption made or changed, once it is in the tree. */
  onAdopted: (id: string) => void;
  /** The last one was decided, so there is nothing here to go on from. */
  onDone: () => void;
}) {
  const strip = useRef<HTMLDetailsElement>(null);
  /** The ones a button was pressed on here, while their cards stand. */
  const decided = useRef(new Set<string>());

  // The button that was pressed goes with its card, and the focus with it. Seen
  // to once the card is gone, when it is known how many are left: several may
  // have been decided at once.
  useEffect(() => {
    const gone = [...decided.current].filter((id) => !waiting.some((one) => one.id === id));
    if (gone.length === 0) return;
    for (const id of gone) decided.current.delete(id);

    const isLost = document.activeElement === null || document.activeElement === document.body;
    if (!isLost) return;
    if (waiting.length > 0) strip.current?.querySelector('summary')?.focus();
    else onDone();
  });

  if (waiting.length === 0) return null;

  return (
    <details ref={strip} className="suggestions" open>
      <summary>
        <Icon name="ai" /> {waiting.length === 1 ? '1 suggestion' : `${waiting.length} suggestions`}
      </summary>
      <ul aria-label="suggestions">
        {waiting.map((suggestion) => (
          <Card
            key={suggestion.id}
            suggestion={suggestion}
            tree={tree}
            onNode={onNode}
            onAdopted={onAdopted}
            onDeciding={() => decided.current.add(suggestion.id)}
          />
        ))}
      </ul>
    </details>
  );
}

function Card({
  suggestion,
  tree,
  onNode,
  onAdopted,
  onDeciding,
}: {
  suggestion: Suggestion;
  tree: Branch;
  onNode: (id: string) => void;
  onAdopted: (id: string) => void;
  onDeciding: () => void;
}) {
  const { id, kind, nodeId, payload, sender, outcomeNote } = suggestion;
  const client = useQueryClient();
  const [rewriting, setRewriting] = useState(false);
  const words = rewritable(suggestion);

  const decision = useMutation({
    mutationFn: (decide: () => Promise<Suggestion>) => decide(),
    onMutate: onDeciding,
    onSuccess: async ({ adoptedNodeId }) => {
      await Promise.all(
        [['suggestions'], ['nodes'], ['node'], ['tasks']].map((queryKey) =>
          client.invalidateQueries({ queryKey }),
        ),
      );
      if (adoptedNodeId !== null) onAdopted(adoptedNodeId);
    },
    // It may have been settled elsewhere, and then it should not go on standing here.
    onError: () => client.invalidateQueries({ queryKey: ['suggestions'] }),
  });

  const on = nodeId === null ? undefined : pathTo(tree, nodeId).at(-1);
  const under = below(on);

  const adoptIt = () => {
    if (
      kind === 'delete' &&
      under > 0 &&
      !window.confirm(
        `Delete “${on?.node?.text ?? payload.nodeText}” and everything under it? This cannot be undone.`,
      )
    ) {
      return;
    }
    decision.mutate(() => adopt(id));
  };

  const adoptRewritten = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const left = Object.fromEntries(
      Object.keys(words).map((field) => [field, String(form.get(field) ?? '')]),
    );
    decision.mutate(() => adopt(id, rewritten(suggestion, left)));
  };

  const said = decision.isError ? nodeComplaint(decision.error) : outcomeNote;

  return (
    <li id={cardId(id)} className="suggestion" tabIndex={-1}>
      <p className="suggestion-what">
        <What suggestion={suggestion} tree={tree} under={under} onNode={onNode} />
        <span className="suggestion-from">{sender}</span>
      </p>

      {rewriting ? (
        <form className="suggestion-words" onSubmit={adoptRewritten}>
          {words.text === undefined ? null : (
            <input
              className="field"
              name="text"
              aria-label="text"
              defaultValue={words.text}
              required
              maxLength={2000}
              autoFocus
            />
          )}
          {words.note === undefined ? null : (
            <textarea
              className="field"
              name="note"
              aria-label="note"
              placeholder="note"
              defaultValue={words.note}
              rows={3}
            />
          )}
          <span className="choices">
            <button className="btn primary" disabled={decision.isPending}>
              Adopt this
            </button>
            <button type="button" className="btn ghost" onClick={() => setRewriting(false)}>
              Cancel
            </button>
          </span>
        </form>
      ) : (
        <>
          {payload.note === undefined || payload.note === null ? null : <Body text={payload.note} />}
          {(payload.links ?? []).map(({ url, title }) => (
            <a key={url} className="link-out" href={url} target="_blank" rel="noreferrer">
              {title ?? url} ↗
            </a>
          ))}
          <span className="choices">
            <button className="btn" disabled={decision.isPending} onClick={adoptIt}>
              Adopt
            </button>
            {Object.keys(words).length === 0 ? null : (
              <button className="btn" disabled={decision.isPending} onClick={() => setRewriting(true)}>
                Rewrite
              </button>
            )}
            <button
              className="btn"
              disabled={decision.isPending}
              onClick={() => decision.mutate(() => reject(id))}
            >
              Reject
            </button>
          </span>
        </>
      )}
      {said === null ? null : (
        <p className="complaint" role="alert">
          {said}
        </p>
      )}
    </li>
  );
}

/** How many nodes are under one. */
const below = (branch: Branch | undefined): number =>
  (branch?.children ?? []).reduce((count, child) => count + 1 + below(child), 0);

/** What would happen, in a line, with the nodes it names as ways to them. */
function What({
  suggestion: { kind, nodeId, otherNodeId, payload },
  tree,
  under,
  onNode,
}: {
  suggestion: Suggestion;
  tree: Branch;
  under: number;
  onNode: (id: string) => void;
}) {
  /** By the name it has now; the one it had then, until it is known here. */
  const named = (id: string | null, then: string | null): ReactNode => (
    <button className="crumb named" onClick={() => onNode(id ?? EVERYTHING)}>
      {id === null ? 'Everything' : (pathTo(tree, id).at(-1)?.node?.text ?? then)}
    </button>
  );
  const node = named(nodeId, payload.nodeText);
  const other = named(otherNodeId, payload.otherNodeText);

  switch (kind) {
    case 'add':
      return (
        <span>
          Add <b>{payload.text}</b> under {node}
        </span>
      );
    case 'edit': {
      const parts = [
        ...(payload.note === undefined ? [] : [payload.note === null ? 'no note' : 'another note']),
        ...(payload.links === undefined ? [] : [payload.links.length === 0 ? 'no links' : 'other links']),
      ];
      return (
        <span>
          Change {node}
          {payload.text === undefined ? null : (
            <>
              {' '}
              to <b>{payload.text}</b>
            </>
          )}
          {parts.length === 0 ? null : `, with ${parts.join(' and ')}`}
        </span>
      );
    }
    case 'move': {
      const { place } = payload;
      return (
        <span>
          Move {node} under {other}
          {place === 'first' ? ', first' : null}
          {typeof place === 'object' ? <>, after {named(place.after, payload.afterText)}</> : null}
        </span>
      );
    }
    case 'merge':
      return (
        <span>
          Merge {node} into {other}
          {under === 0 ? null : ', with what is under it'}
        </span>
      );
    case 'delete':
      return (
        <span>
          Delete {node}
          {under === 0 ? null : ` and the ${under === 1 ? 'node' : `${under} nodes`} under it`}
        </span>
      );
  }
}
