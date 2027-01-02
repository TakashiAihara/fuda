import {
  MARKERS,
  type Marker,
  type NodeChange,
  type NodeRole,
  PRIORITY_MARKERS,
  repeatSays,
  withMarker,
} from '@fuda/core';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { type DragEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { stillShowing } from './api.ts';
import { Icon } from './icons.tsx';
import { combo, shown } from './keys.ts';
import {
  addNode,
  changeRole,
  deleteNode,
  editNode,
  listNodes,
  makeLeavesTasks,
  type MapNode,
  markdownOf,
  moveNode,
  nodeComplaint,
  operate,
} from './nodes.ts';
import { cardId, Suggestions } from './suggestion-cards.tsx';
import { listWaiting, type Shown, shownOnMap } from './suggestions.ts';
import {
  before,
  besides,
  type Branch,
  clampZoom,
  dayOf,
  deepest,
  dropAt,
  EVERYTHING,
  growTree,
  idOf,
  nextOperation,
  pathTo,
  type Pending,
  visibleSelection,
  withAnswered,
  withPending,
  type Zone,
  zoneAt,
} from './tree.ts';
import { XmindDialog, type XmindDialogHandle } from './xmind-dialog.tsx';

const NODES = ['nodes'] as const;
const ZOOM_KEPT = 'fuda-zoom';

/** A line being written on the map: a new node beside or under another, or one's own text. */
type Editing = { kind: 'under' | 'before' | 'after' | 'rename'; id: string };

/** State that a key pressed before the next render can read as it is now. */
function useNow<T>(initial: T | (() => T)) {
  const [value, setValue] = useState(initial);
  const now = useRef(value);
  const set = (next: T) => {
    now.current = next;
    setValue(next);
  };

  return [value, set, () => now.current] as const;
}

/**
 * Changes to nodes, one after another: two presses under way at once could land
 * in the other order. Each is drawn at once and dropped again if it is refused.
 */
function useWrites(client: QueryClient) {
  const [pending, setPending, pendingNow] = useNow<readonly Pending[]>([]);
  const [said, setSaid] = useState<string | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const unanswered = useRef(0);
  /** The keys still to run, apart from the writes: a write they cause goes in the queue. */
  const turns = useRef<Promise<unknown>>(Promise.resolve());
  const waiting = useRef(0);

  const nodesNow = () => withPending(client.getQueryData<MapNode[]>(NODES) ?? [], pendingNow());

  /** What fuda answered goes straight in, so the next key sees it without waiting for a reload. */
  const put = async (update: (nodes: readonly MapNode[]) => MapNode[]) => {
    // One asked for before this change would put the old tree back over it.
    await client.cancelQueries({ queryKey: NODES });
    client.setQueryData<MapNode[]>(NODES, (nodes) => update(nodes ?? []));
    for (const queryKey of [NODES, ['node'], ['tasks']]) void client.invalidateQueries({ queryKey });
  };

  /**
   * Null when it did not go through, after saying so. `typed` is what the person
   * would otherwise lose, so the complaint keeps it.
   */
  const write = <T,>(
    call: () => Promise<T>,
    {
      answered,
      meanwhile,
      typed,
    }: { answered: (value: T) => MapNode[]; meanwhile?: Pending; typed?: string },
  ): Promise<T | null> => {
    if (meanwhile !== undefined) setPending([...pendingNow(), meanwhile]);
    unanswered.current += 1;

    const done = queue.current.then(async () => {
      try {
        const value = await call();
        await put((nodes) => withAnswered(nodes, answered(value)));
        setSaid(null);
        return value;
      } catch (error) {
        setSaid(`${nodeComplaint(error)}${typed === undefined ? '' : ` — not saved: “${typed}”`}`);
        void client.invalidateQueries({ queryKey: NODES });
        return null;
      } finally {
        unanswered.current -= 1;
        setPending(pendingNow().filter((one) => one !== meanwhile));
      }
    });
    queue.current = done;
    return done;
  };

  const remove = (id: string) => {
    unanswered.current += 1;
    const done = queue.current.then(async () => {
      try {
        const { deleted } = await deleteNode(id);
        await put((nodes) => nodes.filter((node) => !deleted.includes(node.id)));
        setSaid(null);
        return true;
      } catch (error) {
        setSaid(nodeComplaint(error));
        return false;
      } finally {
        unanswered.current -= 1;
      }
    });
    queue.current = done;
    return done;
  };

  /**
   * Runs once everything asked for so far has been answered, what the runs
   * before it asked for included: pressing d twice takes a task and then
   * finishes it, and the second has to see the first one's answer.
   */
  const afterwards = (run: () => void) => {
    if (unanswered.current === 0 && waiting.current === 0) {
      run();
      return;
    }
    waiting.current += 1;
    turns.current = turns.current.then(async () => {
      await queue.current;
      waiting.current -= 1;
      run();
    });
  };

  return { pending, nodesNow, write, remove, afterwards, said, clear: () => setSaid(null) };
}

/** The node keys act on, and where it stands in what is drawn. */
type Here = {
  id: string;
  node: MapNode | null;
  branch: Branch;
  parent: Branch | undefined;
  index: number;
  isTop: boolean;
  pressed: string;
};

/**
 * The mind map: one tree with every project, task and thought in it.
 *
 * It is operated as XMind is. The whole map is one stop for the Tab key outside
 * it and holds the focus itself, the selected node being its active descendant,
 * so nothing drawn again can take the focus away. Its keys act only while it
 * has the focus, and Escape gives that back to the page.
 */
export function MindMap({
  person,
  under,
  onUnder,
  opened,
  onOpen,
  onLeave,
}: {
  person: string | null;
  /** The node drilled down to, or null for everything. */
  under: string | null;
  onUnder: (id: string | null) => void;
  /** The node open beside the map, or null while the map is alone. */
  opened: string | null;
  onOpen: (id: string | null) => void;
  /** Gives the focus back to the page. */
  onLeave: () => void;
}) {
  const client = useQueryClient();
  const loaded = useQuery({ queryKey: NODES, queryFn: listNodes });
  const suggested = useQuery({ queryKey: ['suggestions'], queryFn: listWaiting });
  const writes = useWrites(client);

  const [selected, setSelected, selectedNow] = useNow<string>(opened ?? under ?? EVERYTHING);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [levels, setLevels, levelsNow] = useNow(Infinity);
  const [zoom, setZoom, zoomNow] = useNow(() => clampZoom(Number(localStorage.getItem(ZOOM_KEPT)) || 1));
  const [dropping, setDropping] = useState<{ id: string; zone: Zone } | null>(null);
  const dragged = useRef<string | null>(null);
  const map = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDialogElement>(null);
  const xmind = useRef<XmindDialogHandle>(null);

  const viewOf = (nodes: readonly MapNode[]) => {
    const everything = growTree(nodes);
    const path = pathTo(everything, under ?? EVERYTHING);
    // Everything, when what it was narrowed to is gone.
    return { everything, view: path.at(-1) ?? everything, path };
  };
  const { everything: whole, view, path } = viewOf(withPending(loaded.data ?? [], writes.pending));
  const current = visibleSelection(view, selected, levels);
  const selectedNode = pathTo(view, current).at(-1)?.node ?? null;

  // Something else on the screen can open a node too, such as the way down to it.
  useEffect(() => {
    if (opened !== null) setSelected(opened);
  }, [opened]);

  // The map is wider than the screen as soon as it is of any use, so what is
  // selected is brought into it, moving no more than that takes.
  useEffect(() => {
    document.getElementById(domId(current))?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current, loaded.isSuccess]);

  const select = (id: string) => {
    setSelected(id);
    // What is open beside the map is what is selected on it.
    // Nothing is written on the top, so there the map is alone again.
    if (opened !== null) onOpen(id === EVERYTHING ? null : id);
  };

  /** The selection as of now, which can be ahead of what is drawn. */
  const here = (pressed = ''): Here => {
    const now = viewOf(writes.nodesNow()).view;
    const id = visibleSelection(now, selectedNow(), levelsNow());
    const way = pathTo(now, id);
    const branch = way.at(-1) ?? now;
    const parent = way.at(-2);

    return {
      id,
      node: branch.node,
      branch,
      parent,
      index: parent?.children.findIndex((child) => child.id === id) ?? 0,
      isTop: parent === undefined,
      pressed,
    };
  };

  const edit = (id: string, change: NodeChange) =>
    writes.write(() => editNode(id, change), { answered: answeredNode, meanwhile: { id, change } });

  const mark = (node: MapNode, marker: Marker, on = !node.markers.includes(marker)) =>
    void edit(node.id, { markers: withMarker(node.markers, marker, on) });

  const progress = (node: MapNode) => {
    if (node.taskState !== null) {
      const operation = nextOperation(node);
      void writes.write(() => operate(node.id, operation), {
        answered: ({ nextRound, ...task }) => (nextRound === null ? [task] : [task, nextRound]),
      });
    } else if (node.markers.includes('done')) mark(node, 'done', false);
    else mark(node, node.markers.includes('doing') ? 'done' : 'doing', true);
  };

  const showLevels = (count: number) => setLevels(count);

  /** Opens a branch: unfolded, and one more level when the limit would still hide it. */
  const expand = ({ node, branch, isTop }: Here) => {
    // One whose children are gone may still be folded, and would hide the next.
    if (node?.collapsed === true && !isTop) void edit(node.id, { collapsed: false });
    if (branch.children.length === 0) return;
    const depth = pathTo(viewOf(writes.nodesNow()).view, branch.id).length - 1;
    if (depth >= levelsNow()) showLevels(depth + 1);
  };

  const drill = (id: string) => {
    onUnder(idOf(id));
    select(id);
  };

  const write = (kind: Editing['kind']) => {
    const { id, node, isTop } = here();
    if (kind === 'rename') {
      if (node !== null) setEditing({ kind, id });
      return;
    }
    // The top shows nothing beside itself, so a sibling there is a child, as in XMind.
    if (kind !== 'under' && !isTop) {
      setEditing({ kind, id });
      return;
    }
    // Under a folded node, or at the level limit, it would be written out of sight.
    expand(here());
    const depth = pathTo(viewOf(writes.nodesNow()).view, id).length - 1;
    if (depth >= levelsNow()) showLevels(depth + 1);
    setEditing({ kind: 'under', id });
  };

  const commit = ({ kind, id }: Editing, text: string) => {
    if (kind === 'rename') {
      if (text !== writes.nodesNow().find((node) => node.id === id)?.text) {
        void writes.write(() => editNode(id, { text }), {
          answered: answeredNode,
          meanwhile: { id, change: { text } },
          typed: text,
        });
      }
      return;
    }

    const { everything } = viewOf(writes.nodesNow());
    const parent = kind === 'under' ? id : pathTo(everything, id).at(-2)?.id;
    const siblings = pathTo(everything, parent ?? EVERYTHING).at(-1)?.children ?? [];
    const place =
      kind === 'under'
        ? ('last' as const)
        : kind === 'after'
          ? { after: id }
          : before(
              siblings,
              siblings.findIndex((child) => child.id === id),
            );

    void writes
      .write(() => addNode({ parentId: idOf(parent ?? EVERYTHING), text, place }), {
        answered: answeredNode,
        typed: text,
      })
      // Unless the person clicked elsewhere to keep the line.
      .then((added) => added !== null && selectedNow() === id && select(added.id));
  };

  const move = (id: string, parentId: string | null, place: Parameters<typeof moveNode>[2]) =>
    void writes.write(() => moveNode(id, parentId, place), { answered: answeredNode });

  const step = ({ id, parent, index }: Here, by: -1 | 1) => {
    const place = parent === undefined ? null : besides(parent.children, index, by);
    if (parent !== undefined && place !== null) move(id, idOf(parent.id), place);
  };

  const remove = ({ id, node, branch, parent }: Here) => {
    if (node === null || parent === undefined) return;
    if (
      branch.children.length > 0 &&
      !window.confirm(`Delete “${node.text}” and everything under it? This cannot be undone.`)
    ) {
      return;
    }
    void writes.remove(id).then((gone) => {
      // Unless the person has gone elsewhere since.
      if (gone && selectedNow() === id) select(parent.id);
    });
  };

  const zoomTo = (to: number) => {
    setZoom(clampZoom(to));
    localStorage.setItem(ZOOM_KEPT, String(zoomNow()));
  };

  const giveRole = (node: MapNode, role: NodeRole) =>
    void writes.write(() => changeRole(node.id, node.role === role ? null : role), {
      answered: answeredNode,
    });

  /**
   * Every key the map takes, XMind's where XMind has one. The handler and the
   * sheet both read this, so the sheet cannot name a key that does nothing.
   */
  const keys: { combos: string[]; what: string; run: (at: Here) => void }[] = [
    { combos: ['Tab'], what: 'add a node under this one', run: () => write('under') },
    { combos: ['Enter'], what: 'add a node after it', run: () => write('after') },
    { combos: ['Shift+Enter'], what: 'add a node before it', run: () => write('before') },
    { combos: ['F2', 'Space'], what: 'change its text', run: () => write('rename') },
    {
      combos: ['F4'],
      what: 'open it: its note, links, and what was done on it (again to close)',
      run: ({ id, node }) => onOpen(opened !== null || node === null ? null : id),
    },
    { combos: ['Delete', 'Backspace'], what: 'delete it', run: remove },
    {
      combos: ['ArrowLeft'],
      what: 'to the node above it',
      run: ({ parent }) => parent !== undefined && select(parent.id),
    },
    {
      combos: ['ArrowRight'],
      what: 'to the first node under it',
      run: ({ branch, node, isTop }) => {
        const first = branch.children[0];
        if (first !== undefined && (isTop || node?.collapsed !== true)) select(first.id);
      },
    },
    {
      combos: ['ArrowUp', 'ArrowDown'],
      what: 'to the one before or after it',
      run: ({ parent, index, pressed }) => {
        const next = parent?.children[index + (pressed === 'ArrowUp' ? -1 : 1)];
        if (next !== undefined) select(next.id);
      },
    },
    {
      combos: ['Alt+ArrowUp', 'Alt+ArrowDown'],
      what: 'move it up or down',
      run: (at) => step(at, at.pressed === 'Alt+ArrowUp' ? -1 : 1),
    },
    { combos: ['+', '='], what: 'unfold', run: expand },
    {
      combos: ['-'],
      what: 'fold',
      run: ({ node, branch, isTop }) => {
        if (node !== null && !isTop && !node.collapsed && branch.children.length > 0) {
          void edit(node.id, { collapsed: true });
        }
      },
    },
    {
      combos: ['1', '2', '3', '4'],
      what: 'give it priority 1 to 4, or take that away',
      run: ({ node, pressed }) => {
        const marker = PRIORITY_MARKERS[Number(pressed) - 1];
        if (node !== null && marker !== undefined) mark(node, marker);
      },
    },
    {
      combos: ['d'],
      what: 'doing, then done, then neither; a task is taken, finished and reopened',
      run: ({ node }) => node !== null && progress(node),
    },
    { combos: ['f'], what: 'flag it', run: ({ node }) => node !== null && mark(node, 'flag') },
    {
      combos: ['F6'],
      what: 'show only this one and what is under it',
      run: ({ id, isTop }) => !isTop && drill(id),
    },
    {
      combos: ['Shift+F6'],
      what: 'back up one level',
      run: () => onUnder(idOf(path.at(-2)?.id ?? EVERYTHING)),
    },
    {
      combos: ['Alt+1', 'Alt+2', 'Alt+3', 'Alt+4', 'Alt+5', 'Alt+6', 'Alt+7', 'Alt+8', 'Alt+9', 'Alt+0'],
      what: 'show that many levels, or all of them; not saved',
      run: ({ pressed }) => showLevels(pressed === 'Alt+0' ? Infinity : Number(pressed.slice(-1))),
    },
    { combos: ['Ctrl+=', 'Ctrl++'], what: 'larger', run: () => zoomTo(zoomNow() + 0.1) },
    { combos: ['Ctrl+-'], what: 'smaller', run: () => zoomTo(zoomNow() - 0.1) },
    { combos: ['Ctrl+0'], what: 'actual size', run: () => zoomTo(1) },
    { combos: ['?'], what: 'these keys', run: () => sheet.current?.showModal() },
    { combos: ['Escape'], what: 'leave the map, so Tab moves through the page', run: onLeave },
  ];

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Only the map's own: a button on it, or the line being written, has its own keys.
    if (event.target !== event.currentTarget) return;
    const pressed = combo(event.nativeEvent);
    const key = keys.find(({ combos }) => combos.includes(pressed));
    if (key === undefined) return;

    event.preventDefault();
    // After what is being saved: a key pressed right after Enter is about the
    // node Enter added, which has no id until fuda answers.
    if (pressed === 'Escape') onLeave();
    else writes.afterwards(() => key.run(here(pressed)));
  };

  const hold = () => map.current?.focus({ preventScroll: true });

  const isInView = (id: string) => pathTo(viewOf(writes.nodesNow()).view, id).length > 0;

  /** To a node a suggestion names, which the map may be narrowed past. */
  const goTo = (id: string) => {
    if (!isInView(id)) onUnder(null);
    select(id);
  };

  /** To a node that was just made, unfolding what would hide it. */
  const reveal = (id: string) => {
    const above = pathTo(viewOf(writes.nodesNow()).view, id).slice(0, -1);
    for (const { node } of above.slice(1)) {
      if (node?.collapsed === true) void edit(node.id, { collapsed: false });
    }
    if (above.length > levelsNow()) showLevels(above.length);
    goTo(id);
  };

  const overNode = (event: DragEvent<HTMLElement>, id: string): Zone => {
    const box = event.currentTarget.getBoundingClientRect();
    return zoneAt(event.clientY - box.top, box.height, id === view.id);
  };

  const drawing: Drawing = {
    person,
    today: dayOf(new Date()),
    current,
    editing,
    levels,
    dropping,
    suggested: shownOnMap(suggested.data ?? []),
    onSelect: (id) => {
      select(id);
      hold();
    },
    onRename: (id) => {
      select(id);
      if (id !== EVERYTHING) setEditing({ kind: 'rename', id });
    },
    onFold: (branch) => {
      const at = { ...here(), node: branch.node, branch, isTop: false };
      if (branch.node === null) return;
      if (branch.node.collapsed || isCut(branch, view, levels)) expand(at);
      else void edit(branch.node.id, { collapsed: true });
      hold();
    },
    onWritten: (text) => {
      if (editing !== null && text !== '') commit(editing, text);
      setEditing(null);
    },
    onEditorClosed: hold,
    onDragStart: (event, id) => {
      dragged.current = id;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', id);
    },
    onDragOver: (event, id) => {
      const zone = overNode(event, id);
      if (dragged.current === null || dropAt(view, dragged.current, id, zone) === null) return;
      event.preventDefault();
      if (dropping?.id !== id || dropping.zone !== zone) setDropping({ id, zone });
    },
    onDragEnd: () => {
      dragged.current = null;
      setDropping(null);
    },
    onDrop: (event, id) => {
      event.preventDefault();
      const moved = dragged.current;
      const to = moved === null ? null : dropAt(view, moved, id, overNode(event, id));
      if (moved !== null && to !== null) {
        move(moved, to.parentId, to.place);
        select(moved);
      }
      dragged.current = null;
      setDropping(null);
      hold();
    },
  };

  if (loaded.data === undefined) {
    return <p className="empty">{loaded.isError ? loaded.error.message : 'asking fuda…'}</p>;
  }

  return (
    <>
      <div className="map-tools">
        {path.length > 1 ? (
          <nav className="crumbs" aria-label="drilled down to">
            {path.slice(0, -1).map((branch) => (
              <button key={branch.id} className="crumb" onClick={() => onUnder(idOf(branch.id))}>
                {branch.node?.text ?? 'Everything'}
              </button>
            ))}
            <b>{view.node?.text}</b>
          </nav>
        ) : null}
        {deepest(view) > levels ? (
          <button className="btn ghost" onClick={() => showLevels(Infinity)}>
            showing {levels} {levels === 1 ? 'level' : 'levels'} ✕
          </button>
        ) : null}
        <span className="map-buttons">
          <button className="btn" onClick={() => write('under')}>
            Add
          </button>
          <button
            className="btn"
            disabled={selectedNode === null}
            aria-pressed={selectedNode?.role === 'project'}
            onClick={() => selectedNode !== null && giveRole(selectedNode, 'project')}
          >
            Project
          </button>
          <button
            className="btn"
            disabled={selectedNode === null}
            aria-pressed={selectedNode?.role === 'task'}
            onClick={() => selectedNode !== null && giveRole(selectedNode, 'task')}
          >
            Task
          </button>
          <button
            className="btn"
            disabled={selectedNode === null || (pathTo(view, current).at(-1)?.children.length ?? 0) === 0}
            title="Each node at the end of this branch that is not a project or a task yet becomes a task"
            onClick={() =>
              selectedNode !== null &&
              void writes.write(() => makeLeavesTasks(selectedNode.id), { answered: ({ made }) => made })
            }
          >
            Its leaves as tasks
          </button>
          <button
            className="btn"
            disabled={selectedNode === null}
            aria-pressed={opened !== null}
            onClick={() => onOpen(opened === null ? current : null)}
          >
            Open
          </button>
          <button className="btn" onClick={() => xmind.current?.show()}>
            Import
          </button>
          <a className="btn" href={markdownOf(idOf(current))} download title="This branch as markdown">
            Export
          </a>
          <span className="map-zoom">
            <button className="btn icon-btn" aria-label="smaller" onClick={() => zoomTo(zoom - 0.1)}>
              <Icon name="minus" />
            </button>
            <button className="btn" title="actual size" onClick={() => zoomTo(1)}>
              {Math.round(zoom * 100)}%
            </button>
            <button className="btn icon-btn" aria-label="larger" onClick={() => zoomTo(zoom + 0.1)}>
              <Icon name="plus" />
            </button>
          </span>
          <button
            className="btn icon-btn"
            aria-label="the keys"
            title="the keys (?)"
            onClick={() => sheet.current?.showModal()}
          >
            <Icon name="keys" />
          </button>
        </span>
      </div>
      {loaded.isError ? <p className="complaint map-said">{stillShowing}</p> : null}
      {writes.said === null ? null : (
        <p className="complaint map-said" role="alert">
          {writes.said}{' '}
          <button className="btn ghost" onClick={writes.clear}>
            dismiss
          </button>
        </p>
      )}

      {suggested.isError ? (
        <p className="complaint map-said">what agents suggest could not be read: {suggested.error.message}</p>
      ) : null}
      <Suggestions
        waiting={suggested.data ?? []}
        tree={whole}
        onNode={goTo}
        // Not while a node is open: selecting another would close it, with what is being written on it.
        onAdopted={(id) => opened === null && isInView(id) && select(id)}
        onDone={hold}
      />

      <div
        ref={map}
        className="map"
        role="tree"
        tabIndex={0}
        aria-label="mind map"
        aria-activedescendant={domId(current)}
        onKeyDown={onKeyDown}
      >
        <ul className="tree" role="presentation" style={{ zoom }}>
          <Twig branch={view} depth={0} drawing={drawing} />
        </ul>
        {loaded.data.length === 0 && editing === null && drawing.suggested.added.size === 0 ? (
          <p className="hint">Tab adds the first node. ? shows the keys.</p>
        ) : null}
      </div>

      <XmindDialog
        ref={xmind}
        under={selectedNode}
        onImported={(id) => {
          // Asked for now rather than when the stream says so, to have it to go to.
          void client.refetchQueries({ queryKey: NODES }).then(() => reveal(id));
        }}
        onClose={hold}
      />

      <dialog ref={sheet} className="key-sheet" aria-label="the keys" onClose={hold}>
        <h2>Keys, while the map has the focus</h2>
        <table>
          <tbody>
            {keys.map(({ combos, what }) => (
              <tr key={what}>
                <td>
                  {(combos.length > 4 ? [combos[0], combos.at(-1)] : combos).map((one, index) => (
                    <span key={one}>
                      {index === 0 ? '' : combos.length > 4 ? ' … ' : ' / '}
                      <kbd>{shown(one ?? '')}</kbd>
                    </span>
                  ))}
                </td>
                <td>{what}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="reply-hint">
          Click selects, a double click changes the text, and a node can be dragged under another one or
          beside it.
        </p>
        <form method="dialog">
          <button className="btn">close</button>
        </form>
      </dialog>
    </>
  );
}

/** What a node is called by a screen reader: its text, and what it is when it is something. */
const spoken = (node: MapNode | null): string => {
  if (node === null) return 'Everything';
  if (node.taskState !== null) return `${node.text}, task, ${STATE_SAYS[node.taskState]}`;
  return node.role === null ? node.text : `${node.text}, ${node.role}`;
};

const answeredNode = (node: MapNode) => [node];

/** From where a suggestion is on the map to where it is decided. */
const toCard = (id: string) => {
  const card = document.getElementById(cardId(id));
  card?.closest('details')?.setAttribute('open', '');
  card?.focus();
};

const domId = (id: string) => `node-${id}`;

/** Whether the level limit hides what is under a branch that is not folded. */
const isCut = (branch: Branch, view: Branch, levels: number) =>
  pathTo(view, branch.id).length - 1 === levels && branch.children.length > 0;

/** What every node on the map is drawn with. */
type Drawing = {
  person: string | null;
  today: string;
  current: string;
  editing: Editing | null;
  levels: number;
  dropping: { id: string; zone: Zone } | null;
  /** What agents suggest and the person has not decided. */
  suggested: Shown;
  onSelect: (id: string) => void;
  onRename: (id: string) => void;
  onFold: (branch: Branch) => void;
  /** With the text, or an empty one when it was given up. */
  onWritten: (text: string) => void;
  onEditorClosed: () => void;
  onDragStart: (event: DragEvent<HTMLElement>, id: string) => void;
  onDragOver: (event: DragEvent<HTMLElement>, id: string) => void;
  onDragEnd: () => void;
  onDrop: (event: DragEvent<HTMLElement>, id: string) => void;
};

function Twig({ branch, depth, drawing }: { branch: Branch; depth: number; drawing: Drawing }) {
  const { id, node, children } = branch;
  const { current, editing, levels, dropping } = drawing;
  const folded = depth > 0 && node?.collapsed === true;
  const cut = depth === levels;
  const hidden = folded || cut ? children.length : 0;
  // A folded branch hides these too; they are all above the map.
  const added = folded || cut ? [] : (drawing.suggested.added.get(id) ?? []);
  const changes = drawing.suggested.changed.get(id) ?? [];
  const editor = (initial: string) => (
    <Editor initial={initial} onWritten={drawing.onWritten} onClosed={drawing.onEditorClosed} />
  );
  const writing = (kind: Editing['kind'], at: string) =>
    editing?.kind === kind && editing.id === at ? (
      <li key={kind} role="presentation">
        {editor('')}
      </li>
    ) : null;

  return (
    <li
      role="treeitem"
      id={domId(id)}
      aria-selected={id === current}
      aria-level={depth + 1}
      aria-label={`${spoken(node)}${changes.length === 0 ? '' : ', a change is suggested'}`}
      {...(children.length === 0 ? {} : { 'aria-expanded': hidden === 0 })}
    >
      {editing?.kind === 'rename' && editing.id === id ? (
        editor(node?.text ?? '')
      ) : (
        <div
          className={[
            'node',
            depth === 0 ? 'root' : '',
            node?.role ?? '',
            node?.taskState === 'done' ? 'done' : '',
            id === current ? 'selected' : '',
            dropping?.id === id ? `drop-${dropping.zone}` : '',
          ]
            .filter((name) => name !== '')
            .join(' ')}
          draggable={node !== null && depth > 0}
          onClick={() => drawing.onSelect(id)}
          onDoubleClick={() => drawing.onRename(id)}
          onDragStart={(event) => drawing.onDragStart(event, id)}
          onDragOver={(event) => drawing.onDragOver(event, id)}
          onDragEnd={drawing.onDragEnd}
          onDrop={(event) => drawing.onDrop(event, id)}
        >
          {node === null ? (
            <span className="node-text">Everything</span>
          ) : (
            <Label node={node} person={drawing.person} today={drawing.today} />
          )}
          {changes.length === 0 ? null : (
            <span
              className="tag suggested"
              role="img"
              aria-label="a change is suggested"
              title="a change is suggested"
              onClick={(event) => {
                // The node under it would take the focus back to the map.
                event.stopPropagation();
                toCard(changes[0]?.id ?? '');
              }}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              <Icon name="ai" />
            </span>
          )}
        </div>
      )}
      {depth === 0 || children.length === 0 ? null : (
        <button
          className="fold"
          tabIndex={-1}
          aria-label={hidden === 0 ? `fold ${node?.text}` : `unfold ${node?.text}`}
          onClick={() => drawing.onFold(branch)}
        >
          {hidden === 0 ? <Icon name="minus" /> : `+${hidden}`}
        </button>
      )}
      {(hidden > 0 || children.length + added.length === 0) &&
      !(editing?.kind === 'under' && editing.id === id) ? null : (
        <ul role="group">
          {hidden > 0
            ? null
            : children.flatMap((child) => [
                writing('before', child.id),
                <Twig key={child.id} branch={child} depth={depth + 1} drawing={drawing} />,
                writing('after', child.id),
              ])}
          {writing('under', id)}
          {added.map((suggestion) => (
            // Not a node yet, so not one for the keys either: its card is where it is decided.
            <li key={suggestion.id} role="presentation">
              <div
                className="node ghost"
                title={`suggested by ${suggestion.sender}`}
                onClick={() => toCard(suggestion.id)}
              >
                <span className="node-text">{suggestion.payload.text}</span>
                <Icon name="ai" label="suggested" className="ai" />
              </div>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

const MARKER_SAYS: Record<Marker, string> = {
  'priority-1': 'priority 1',
  'priority-2': 'priority 2',
  'priority-3': 'priority 3',
  'priority-4': 'priority 4',
  doing: 'doing',
  done: 'done',
  flag: 'flag',
  star: 'star',
  question: 'question',
};

/** A marker as it is drawn: a priority as a numbered disc, as XMind draws them, the rest as icons. */
export function Mark({ marker }: { marker: Marker }) {
  if (!marker.startsWith('priority-')) {
    return (
      <Icon
        name={marker as Exclude<Marker, `priority-${string}`>}
        label={MARKER_SAYS[marker]}
        className={`mark ${marker}`}
      />
    );
  }
  return (
    <span
      className={`mark disc ${marker}`}
      role="img"
      aria-label={MARKER_SAYS[marker]}
      title={MARKER_SAYS[marker]}
    >
      {marker.slice(-1)}
    </span>
  );
}

const STATE_SAYS = { not_started: 'not started', in_progress: 'in progress', done: 'done' } as const;

/** A sender short enough for a node: whose session it is shows in full when it is pointed at. */
export const shortly = (sender: string): string => (sender.length > 16 ? `${sender.slice(0, 15)}…` : sender);

/** What a node says about itself on one line, on the map and in the list of tasks. */
export function Label({ node, person, today }: { node: MapNode; person: string | null; today: string }) {
  const overdue = node.dueOn !== null && node.dueOn < today && node.taskState !== 'done';
  const [links, isAgents] = [node.links.length, person !== null && node.addedBy !== person];

  return (
    <>
      {node.role === 'project' ? <Icon name="project" label="project" className="role" /> : null}
      {node.taskState === null ? null : (
        <Icon
          name={`task-${node.taskState}`}
          label={`task, ${STATE_SAYS[node.taskState]}`}
          className={`role state-${node.taskState}`}
        />
      )}
      {MARKERS.filter((marker) => node.markers.includes(marker)).map((marker) => (
        <Mark key={marker} marker={marker} />
      ))}
      <span className="node-text">{node.text}</span>
      {node.heldBy === null || node.heldBy === person ? null : (
        <span className="tag holder" title={`held by ${node.heldBy}`}>
          {shortly(node.heldBy)}
        </span>
      )}
      {node.stalled ? (
        <Icon name="stalled" label="stalled: nothing heard from who holds it" className="stalled" />
      ) : null}
      {node.dueOn === null || node.taskState === 'done' ? null : (
        <span className={`tag due ${overdue ? 'overdue' : ''}`} title={`due ${node.dueOn}`}>
          {node.dueOn.slice(5)}
        </span>
      )}
      {node.repeat === null ? null : <Icon name="repeat" label={`repeats ${repeatSays(node.repeat)}`} />}
      {links === 0 ? null : <Icon name="link" label={links === 1 ? '1 link' : `${links} links`} />}
      {node.note === null ? null : <Icon name="note" label="has a note" />}
      {isAgents ? <Icon name="ai" label={`written by ${node.addedBy}`} className="ai" /> : null}
    </>
  );
}

/**
 * The line being written. Enter keeps it, and so does clicking elsewhere, as in
 * XMind; Escape gives it up.
 */
function Editor({
  initial,
  onWritten,
  onClosed,
}: {
  initial: string;
  onWritten: (text: string) => void;
  onClosed: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  // Taking the line away blurs it, which must not keep it a second time.
  const over = useRef(false);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const finish = (text: string) => {
    if (over.current) return;
    over.current = true;
    onWritten(text.trim());
  };

  return (
    <input
      ref={input}
      className="node node-editor"
      aria-label="the node's text"
      defaultValue={initial}
      maxLength={2000}
      onBlur={(event) => finish(event.currentTarget.value)}
      onKeyDown={(event) => {
        // The Enter that settles a conversion belongs to the input method.
        if (event.nativeEvent.isComposing) return;
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        event.preventDefault();
        finish(event.key === 'Enter' ? event.currentTarget.value : '');
        onClosed();
      }}
    />
  );
}
