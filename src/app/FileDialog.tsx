import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FileDialogChoice, FileDialogState, FileDialogView } from "../worker/runtime/dialog-bridge";

export interface FileDialogRequest extends FileDialogView {
  id: number;
  /** For a script, which sees no title. */
  text: string;
  worker: Worker | MessagePort;
  directory: string;
  entries: NonNullable<FileDialogState["entries"]>;
  /** What the worker has said last. */
  state: FileDialogState;
  choose: (choice: FileDialogChoice | null) => void;
}

function matches(name: string, pattern: string) {
  const lower = name.toLowerCase();
  return pattern.toLowerCase().split(";").some(mask => {
    if (mask === "*.*" || mask === "*") return true;
    // Match guest wildcards as data. Backtrack only to the last asterisk.
    let i = 0, j = 0, star = -1, retry = 0;
    while (i < lower.length) {
      if (mask[j] === "?" || mask[j] === lower[i]) { i++; j++; }
      else if (mask[j] === "*") { star = j++; retry = i; }
      else if (star !== -1) { j = star + 1; i = ++retry; }
      else return false;
    }
    while (mask[j] === "*") j++;
    return j === mask.length;
  });
}

/** The worker owns the guest filesystem, validation, and overwrite check. */
export function FileDialog({ choose, initial, caption, filters, save, multiple, directory, entries, state, ...request }: FileDialogRequest) {
  const dialog = useRef<HTMLDialogElement>(null), field = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(initial);
  const [index, setIndex] = useState(filters[request.index - 1] ? request.index : 1);
  // Of the name that was tried. Another one has nothing wrong with it yet.
  const [answer, setAnswer] = useState(state);
  useEffect(() => setAnswer(state), [state]);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    field.current!.focus();
    field.current!.select();
    // Any button that the harness presses cancels.
    const closed = (window as any).__BS__?.harness?.addLiveModal?.({
      box: { text: request.text, caption }, dismiss: () => choose(null),
      choose: (value: string, filter = request.index, replace = false) => choose({ name: value, index: filter, replace }),
    });
    return () => { closed?.(); element.close(); };
  }, []);

  const type = (value: string) => { setName(value); setAnswer({}); };
  const submit = (value: string, replace = false) => choose({ name: value, index, replace });
  const { error, overwrite } = answer;
  const folders = new Set(entries.filter(entry => entry.dir).map(entry => entry.name));
  const shown = entries
    .filter(entry => entry.dir || matches(entry.name, filters[index - 1]?.pattern ?? "*"))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  return (
    <dialog ref={dialog} data-host-keys="" aria-label={caption}
      onCancel={e => { e.preventDefault(); choose(null); }}
      style={{ width: "min(32rem, 85vw)", borderRadius: 8, padding: 20, colorScheme: "light dark" }}>
      <form onSubmit={e => { e.preventDefault(); submit(name, !!overwrite); }}
        style={{ display: "grid", gap: 10, minWidth: 0 }}>
        <strong style={{ overflowWrap: "anywhere" }}>{caption}</strong>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button type="button" disabled={directory.length <= 3} onClick={() => submit("..")}>Up</button>
          <span dir="ltr" style={{ overflowWrap: "anywhere" }}>{directory}</span>
        </div>
        <select size={10} multiple={multiple} aria-label="Files and folders" style={{ width: "100%", minWidth: 0 }}
          onChange={e => {
            const names = Array.from(e.currentTarget.selectedOptions, option => option.value).filter(each => !folders.has(each));
            if (names.length > 0) type(names.length > 1 ? names.map(each => `"${each}"`).join(" ") : names[0]!);
          }}
          onDoubleClick={e => { if (e.currentTarget.value) submit(e.currentTarget.value); }}
          onKeyDown={e => {
            if (e.key === "Enter" && e.currentTarget.value) { e.preventDefault(); submit(e.currentTarget.selectedOptions.length > 1 ? name : e.currentTarget.value); }
          }}>
          {shown.map(entry => <option key={entry.name} value={entry.name}>{entry.name}{entry.dir ? "\\" : ""}</option>)}
        </select>
        <input ref={field} aria-label="File name" placeholder="File name" value={name} required
          onChange={e => type(e.target.value)} />
        {filters.length > 0 && (
          <select aria-label="File type" value={index} style={{ width: "100%", minWidth: 0 }}
            onChange={e => { setIndex(Number(e.target.value)); setAnswer({}); }}>
            {filters.map((f, i) => <option key={i} value={i + 1}>{f.label}</option>)}
          </select>
        )}
        {error && <span role="alert">{error}</span>}
        {overwrite && <span role="alert">Replace the existing file “{overwrite}”?</span>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" onClick={() => choose(null)}>Cancel</button>
          <button type="submit">{overwrite ? "Replace" : save ? "Save" : "Open"}</button>
        </div>
      </form>
    </dialog>
  );
}
