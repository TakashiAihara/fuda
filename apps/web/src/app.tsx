import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Activity, Toasts } from './activity.tsx';
import { personIdentity } from './api.ts';
import { Detail, NothingSelected } from './detail.tsx';
import { List } from './list.tsx';
import { useLiveChanges } from './live.ts';
import { MindMap } from './map.tsx';
import { NodePane } from './node-detail.tsx';
import { readNode } from './nodes.ts';
import { useWhere, type View, VIEWS } from './selection.ts';
import { needsToken } from './sign-in.ts';
import { SignIn } from './sign-in.tsx';
import { Tasks } from './tasks.tsx';

const VIEW_NAMES: Record<View, string> = { list: 'List', map: 'Mind map', tasks: 'Tasks' };

/** The screen, or what asks for the token where fuda has one and this browser has not given it. */
export function App() {
  const who = useQuery({
    queryKey: ['person'],
    queryFn: personIdentity,
    staleTime: Infinity,
    // Asked afresh, the refusal would be gone for a moment, and a token being
    // typed with it.
    refetchOnReconnect: false,
  });

  return needsToken(who.error) ? <SignIn /> : <Screen who={who} />;
}

/**
 * One screen. On the left the list, the mind map or the tasks, switched in
 * place; what you opened in the middle; and what the agents have been doing on
 * the right — kept so it can be looked back at, with a toast for what arrives
 * while it is open. Nothing navigates anywhere.
 *
 * The mind map is the subject while it is shown, so it has the whole width
 * until something is opened from it.
 */
function Screen({ who }: { who: UseQueryResult<string> }) {
  const [{ view, item, node, under }, go] = useWhere();
  const [closed, setClosed] = useState(false);
  const views = useRef<HTMLElement>(null);
  // Null rather than a placeholder name: what this person can answer is decided
  // by that name, and it is better to show none of it than to show the wrong
  // part until it arrives.
  const person = who.data ?? null;

  useLiveChanges();

  // Only for whether the open node is a task, whose activity is shown beside it.
  const open = useQuery({
    queryKey: ['node', node],
    queryFn: () => readNode(node ?? ''),
    enabled: node !== null,
  });
  const task = node !== null && open.data?.role === 'task' ? node : null;

  const openItem = (id: string) => go({ item: id });
  const openNode = (id: string) => go({ node: id, item: null });
  const alone = view === 'map' && item === null && node === null;

  const switcher = (
    <nav className="views" aria-label="views" ref={views}>
      {VIEWS.map((name) => (
        <button
          key={name}
          className="view"
          aria-current={name === view ? 'page' : undefined}
          // What is open belongs to the view it was opened from, except that a
          // task is the same node on the map and among the tasks.
          onClick={() => go({ view: name, item: null, ...(name === 'list' ? { node: null } : {}) })}
        >
          {VIEW_NAMES[name]}
        </button>
      ))}
    </nav>
  );

  const detail =
    item !== null ? (
      <>
        {node === null ? null : (
          <button className="back" onClick={() => go({ item: null })}>
            ← {open.data?.text ?? 'back'}
          </button>
        )}
        <Detail key={item} id={item} person={person} onOpen={openItem} onTask={openNode} />
      </>
    ) : node !== null ? (
      <NodePane
        key={node}
        id={node}
        person={person}
        onNode={openNode}
        onItem={openItem}
        onClose={() => go({ node: null })}
      />
    ) : (
      <NothingSelected />
    );

  return (
    <div className={`screen ${view === 'map' ? 'mapping' : ''} ${alone ? 'alone' : ''}`.trim()}>
      {view === 'map' ? (
        <section className="region" aria-label="the mind map">
          <header>{switcher}</header>
          <MindMap
            person={person}
            under={under}
            onUnder={(id) => go({ under: id })}
            opened={item === null ? node : null}
            onOpen={(id) => go({ node: id, item: null })}
            onLeave={() => views.current?.querySelector<HTMLElement>('[aria-current]')?.focus()}
          />
        </section>
      ) : view === 'tasks' ? (
        <section className="region" aria-label="the tasks">
          <header>{switcher}</header>
          <Tasks
            person={person}
            selected={node}
            under={under}
            onSelect={openNode}
            onUnder={(id) => go({ under: id })}
          />
        </section>
      ) : (
        <section className="region" aria-label="the list">
          <header>
            {switcher}
            <h2>{closed ? 'Closed items' : 'Waiting on you'}</h2>
          </header>
          {who.data === undefined ? (
            <p className="empty">{who.isError ? who.error.message : 'asking fuda…'}</p>
          ) : (
            <List
              person={who.data}
              selected={item}
              onSelect={(id) => go({ item: id, node: null })}
              closed={closed}
              onClosedChange={setClosed}
            />
          )}
        </section>
      )}

      {alone ? null : (
        <>
          <section className="region" aria-label="the selected item">
            {detail}
          </section>

          <section className="region" aria-label="activity">
            <header>
              <h2>{task === null ? 'Activity' : 'Activity on this task'}</h2>
            </header>
            <div className="scroll">
              <Activity task={task} onOpen={openItem} />
            </div>
          </section>
        </>
      )}

      <Toasts />
    </div>
  );
}
