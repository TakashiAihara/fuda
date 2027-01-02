import { readXmind, type XmindSheet } from '@fuda/core';
import { type Ref, useImperativeHandle, useRef, useState } from 'react';
import { importXmind, nodeComplaint } from './nodes.ts';

export type XmindDialogHandle = { show: () => void };

/** What of a sheet stays behind, in words, or null when all of it comes. */
export const leftBehind = ({ notCarried }: Pick<XmindSheet, 'notCarried'>): string | null => {
  const counted = Object.entries(notCarried).filter(([, count]) => count > 0);
  return counted.length === 0 ? null : counted.map(([name, count]) => `${count} ${name}`).join(', ');
};

/**
 * Brings a sheet of an XMind file in under a node. The file is read here, in
 * the browser, so what would stay behind is said before anything is written.
 */
export function XmindDialog({
  ref,
  under,
  onImported,
  onClose,
}: {
  ref: Ref<XmindDialogHandle>;
  /** The node it goes under, null for the top. */
  under: { id: string; text: string } | null;
  onImported: (nodeId: string) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [sheets, setSheets] = useState<XmindSheet[]>([]);
  const [chosen, setChosen] = useState(0);
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A new one each time it is shown, since a file input cannot be emptied otherwise.
  const [time, setTime] = useState(0);
  // Which file was asked for last: one that takes longer to read must not come
  // in over it.
  const asked = useRef(0);
  const sheet = sheets[chosen];
  const complaint = said ?? sheet?.problem ?? null;
  const behind = sheet === undefined ? null : leftBehind(sheet);

  const read = async (file: File | undefined) => {
    asked.current += 1;
    const mine = asked.current;
    setSheets([]);
    setChosen(0);
    setSaid(null);
    if (file === undefined) return;
    try {
      const found = await readXmind(new Uint8Array(await file.arrayBuffer()));
      if (mine === asked.current) setSheets(found);
    } catch (error) {
      if (mine === asked.current) setSaid(error instanceof Error ? error.message : String(error));
    }
  };

  useImperativeHandle(ref, () => ({
    show: () => {
      void read(undefined);
      setTime((before) => before + 1);
      dialog.current?.showModal();
    },
  }));

  const bring = async () => {
    if (sheet === undefined) return;
    setBusy(true);
    try {
      const { nodeId } = await importXmind(under?.id ?? null, sheet.nodes);
      dialog.current?.close();
      onImported(nodeId);
    } catch (error) {
      setSaid(nodeComplaint(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="key-sheet xmind"
      aria-label="import from XMind"
      // Once it is sent it cannot be called off, and closing would look as if it was.
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
      onClose={onClose}
    >
      <h2>Import from XMind</h2>
      <p>
        It goes under <b>{under?.text ?? 'Everything'}</b>, as plain nodes with their priorities.
      </p>
      <input
        key={time}
        type="file"
        accept=".xmind"
        aria-label="the XMind file"
        onChange={(event) => void read(event.target.files?.[0])}
      />
      {sheets.length > 1 ? (
        <label className="node-field">
          sheet
          <select
            className="field"
            value={chosen}
            onChange={(event) => setChosen(Number(event.target.value))}
          >
            {sheets.map(({ title }, index) => (
              // Two sheets may have one title.
              <option key={`${index} ${title}`} value={index}>
                {title}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {sheet === undefined || sheet.problem !== null ? null : (
        <p>
          {sheet.nodes.length} nodes.{behind === null ? '' : ` What does not come over: ${behind}.`}
        </p>
      )}
      {complaint === null ? null : (
        <p className="complaint" role="alert">
          {complaint}
        </p>
      )}
      <div className="reply-actions">
        <button
          className="btn primary"
          disabled={sheet === undefined || sheet.problem !== null || busy}
          onClick={() => void bring()}
        >
          Import
        </button>
        <button className="btn" disabled={busy} onClick={() => dialog.current?.close()}>
          Cancel
        </button>
      </div>
    </dialog>
  );
}
