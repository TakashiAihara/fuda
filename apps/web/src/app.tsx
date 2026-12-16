import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { personIdentity } from './api.ts';
import { Activity } from './activity.tsx';
import { Detail, NothingSelected } from './detail.tsx';
import { List } from './list.tsx';
import { useLiveChanges } from './live.ts';
import { useSelection } from './selection.ts';

/**
 * One screen. The list on the left, the item you opened in the middle, and
 * what the agents have been doing on the right — kept so it can be looked
 * back at, with a toast for what arrives while it is open. Nothing navigates
 * anywhere.
 */
export function App() {
  const [selected, select] = useSelection();
  const [closed, setClosed] = useState(false);
  const who = useQuery({ queryKey: ['person'], queryFn: personIdentity, staleTime: Infinity });

  useLiveChanges();

  return (
    <div className="screen">
      <section className="region" aria-label="the list">
        <header>
          <h2>{closed ? 'Closed items' : 'Waiting on you'}</h2>
        </header>
        {who.data === undefined ? (
          <p className="empty">{who.isError ? who.error.message : 'asking fuda…'}</p>
        ) : (
          <List
            person={who.data}
            selected={selected}
            onSelect={select}
            closed={closed}
            onClosedChange={setClosed}
          />
        )}
      </section>

      <section className="region" aria-label="the selected item">
        {selected === null ? (
          <NothingSelected />
        ) : (
          // Null rather than a placeholder name: which sections this person can
          // answer is decided by that name, and it is better to show none of
          // them than to show the wrong ones until it arrives.
          <Detail key={selected} id={selected} person={who.data ?? null} onOpen={select} />
        )}
      </section>

      <section className="region" aria-label="activity">
        <header>
          <h2>Activity</h2>
        </header>
        <div className="scroll">
          <Activity onOpen={select} />
        </div>
      </section>
    </div>
  );
}
