import type { TaskState } from '@fuda/core';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { stillShowing } from './api.ts';
import { Label } from './map.tsx';
import { listNodes, type ListedTask, listTasks, tasksShown } from './nodes.ts';
import { dayOf } from './tree.ts';

const HEADINGS: [state: TaskState, heading: string][] = [
  ['in_progress', 'In progress'],
  ['not_started', 'Not started'],
  ['done', 'Done'],
];

/**
 * The tasks out of the whole tree, for when the question is what there is to do
 * rather than where it belongs. The same nodes as on the mind map: there is no
 * copy to keep in step.
 *
 * In the server's order: by state, then priority, then date. An order to find
 * things in, not advice on what to do next.
 */
export function Tasks({
  person,
  selected,
  under: asked,
  onSelect,
  onUnder,
}: {
  person: string | null;
  selected: string | null;
  under: string | null;
  onSelect: (id: string) => void;
  onUnder: (id: string | null) => void;
}) {
  const [done, setDone] = useState(false);
  const nodes = useQuery({ queryKey: ['nodes'], queryFn: listNodes });
  // One that was deleted narrows nothing, as on the mind map. Otherwise the
  // tasks would all be hidden under a list that says every project.
  const isGone = nodes.data !== undefined && !nodes.data.some((node) => node.id === asked);
  const under = isGone ? null : asked;
  const tasks = useQuery({
    queryKey: ['tasks', done, under],
    queryFn: () => listTasks({ done, under }),
    placeholderData: keepPreviousData,
  });
  // What it is narrowed to is named even when it is not a project: the mind
  // map can be drilled down to any node.
  const choices = (nodes.data ?? []).filter((node) => node.role === 'project' || node.id === under);
  const today = dayOf(new Date());

  return (
    <>
      <div className="list-controls">
        <label className="list-search">
          Under
          <select
            className="field"
            value={under ?? ''}
            onChange={(event) => onUnder(event.target.value === '' ? null : event.target.value)}
          >
            <option value="">every project</option>
            {choices.map((node) => (
              <option key={node.id} value={node.id}>
                {node.text}
              </option>
            ))}
          </select>
        </label>
        <label className="list-closed">
          <input type="checkbox" checked={done} onChange={(event) => setDone(event.target.checked)} />
          Done
        </label>
      </div>
      <div className="scroll">
        {tasks.data === undefined ? (
          <p className="empty">{tasks.isError ? tasks.error.message : 'asking fuda…'}</p>
        ) : (
          <>
            {tasks.isError ? <p className="complaint">{stillShowing}</p> : null}
            {tasks.data.length === 0 ? (
              <p className="empty">{done ? 'Nothing is done yet.' : 'No task is open.'}</p>
            ) : null}
            {HEADINGS.map(([state, heading]) => {
              const rows = tasks.data.filter((task) => task.taskState === state);
              return rows.length === 0 ? null : (
                <div key={state} role="group" aria-label={heading}>
                  <h3 className="group">
                    {heading} <span className="count">{rows.length}</span>
                  </h3>
                  {rows.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      person={person}
                      today={today}
                      selected={task.id === selected}
                      onSelect={onSelect}
                    />
                  ))}
                </div>
              );
            })}
            {tasks.data.length < tasksShown ? null : (
              <p className="empty">
                These are the first {tasksShown}. Narrow it to a project to see the rest.
              </p>
            )}
          </>
        )}
      </div>
    </>
  );
}

function TaskRow({
  task,
  person,
  today,
  selected,
  onSelect,
}: {
  task: ListedTask;
  person: string | null;
  today: string;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <button className="row" aria-current={selected ? 'true' : 'false'} onClick={() => onSelect(task.id)}>
      <span className="rail" />
      <span>
        <span className={`task-label ${task.taskState}`}>
          <Label node={task} person={person} today={today} />
        </span>
        <span className="row-meta">
          {task.heldBy !== null && task.heldBy === person ? <span className="owed taken">yours</span> : null}
          {task.project === null ? null : <span>{task.project.text}</span>}
          {task.plannedOn === null ? null : (
            <span>
              planned {task.plannedOn}
              {task.plannedTime === null ? '' : ` ${task.plannedTime}`}
            </span>
          )}
        </span>
        {task.nextStep === null ? null : <span className="row-next">Next: {task.nextStep.text}</span>}
      </span>
    </button>
  );
}
