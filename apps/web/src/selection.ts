import { useCallback, useState } from 'react';

export const VIEWS = ['list', 'map', 'tasks'] as const;
export type View = (typeof VIEWS)[number];

/**
 * Where the person is: which view, what is open in it, and which node the map
 * or the tasks are narrowed to.
 *
 * All of it is in the query rather than in a route, so a link to an item or a
 * node is a link and nothing navigates anywhere. An item opened from a task
 * keeps the task beside it, which is what leads back.
 */
export type Where = {
  view: View;
  item: string | null;
  node: string | null;
  /** The node whose tree is the whole view, or null for everything. */
  under: string | null;
};

/** The empty parameter reads as nothing, because that is what an empty link is. */
export function whereIn(search: string): Where {
  const params = new URLSearchParams(search);
  const said = (name: string) => params.get(name) || null;

  return {
    view: VIEWS.find((view) => view === params.get('view')) ?? 'list',
    item: said('item'),
    node: said('node'),
    under: said('under'),
  };
}

/** The query for a place, keeping whatever else was in it. */
export function searchFor(where: Where, search: string): string {
  const params = new URLSearchParams(search);
  const set = (name: string, value: string | null) =>
    value === null ? params.delete(name) : params.set(name, value);

  set('view', where.view === 'list' ? null : where.view);
  set('item', where.item);
  set('node', where.node);
  set('under', where.under);

  const query = params.toString();
  return query === '' ? '' : `?${query}`;
}

/**
 * `replaceState` writes no history entry, so there is nothing for the back
 * button to disagree with and the address is read once.
 */
export function useWhere(): readonly [Where, (to: Partial<Where>) => void] {
  const [where, setWhere] = useState(() => whereIn(window.location.search));

  const go = useCallback((to: Partial<Where>) => {
    // From the address rather than from the last render, so two moves in one
    // event do not undo each other.
    const next = { ...whereIn(window.location.search), ...to };

    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${searchFor(next, window.location.search)}`,
    );
    setWhere(next);
  }, []);

  return [where, go] as const;
}
