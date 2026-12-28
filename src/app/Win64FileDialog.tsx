import React, { useEffect, useRef, useState } from "react";

export interface Win64FileDialogRequest {
  port: MessagePort;
  save: boolean;
  caption: string;
  initial: string;
  filters: { label: string; pattern: string }[];
  index: number;
}
interface Listing { directory: string; entries: { name: string; dir: boolean }[] }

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
export function Win64FileDialog({ request, onClose }: { request: Win64FileDialogRequest; onClose: () => void }) {
  const { port, initial, caption, filters, save } = request;
  const dialog = useRef<HTMLDialogElement>(null);
  const [listing, setListing] = useState<Listing>({ directory: "", entries: [] });
  const [name, setName] = useState(initial);
  const [index, setIndex] = useState(filters[request.index - 1] ? request.index : 1);
  const [error, setError] = useState("");
  const [overwrite, setOverwrite] = useState("");
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    port.onmessage = event => {
      const data = event.data;
      if (data.close) { port.close(); onClose(); return; }
      if (data.entries) setListing(data);
      setError(data.error || "");
      setOverwrite(data.overwrite || "");
    };
    return () => { port.onmessage = null; };
  }, [port, onClose]);

  function choose(value: string, replace = false) {
    port.postMessage({ name: value, index, replace });
  }
  const entries = listing.entries
    .filter(entry => entry.dir || matches(entry.name, filters[index - 1]?.pattern ?? "*"))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  return (
    <dialog ref={dialog} data-host-keys="" aria-label={caption}
      onCancel={e => { e.preventDefault(); port.postMessage(null); }}
      style={{ width: "min(32rem, 85vw)", borderRadius: 8, padding: 20, colorScheme: "light dark" }}>
      <form onSubmit={e => { e.preventDefault(); choose(name, !!overwrite); }}
        style={{ display: "grid", gap: 10, minWidth: 0 }}>
        <strong style={{ overflowWrap: "anywhere" }}>{caption}</strong>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button type="button" disabled={listing.directory.length <= 3} onClick={() => choose("..")}>Up</button>
          <span dir="ltr" style={{ overflowWrap: "anywhere" }}>{listing.directory}</span>
        </div>
        <select size={10} aria-label="Files and folders" style={{ width: "100%", minWidth: 0 }}
          onChange={e => { setName(e.currentTarget.value); setOverwrite(""); setError(""); }}
          onDoubleClick={e => { if (e.currentTarget.value) choose(e.currentTarget.value); }}
          onKeyDown={e => {
            if (e.key === "Enter" && e.currentTarget.value) { e.preventDefault(); choose(e.currentTarget.value); }
          }}>
          {entries.map(entry => <option key={entry.name} value={entry.name}>{entry.name}{entry.dir ? "\\" : ""}</option>)}
        </select>
        <input autoFocus aria-label="File name" placeholder="File name" value={name} required
          onChange={e => { setName(e.target.value); setOverwrite(""); setError(""); }} />
        {filters.length > 0 && (
          <select aria-label="File type" value={index} style={{ width: "100%", minWidth: 0 }}
            onChange={e => { setIndex(Number(e.target.value)); setOverwrite(""); }}>
            {filters.map((f, i) => <option key={i} value={i + 1}>{f.label}</option>)}
          </select>
        )}
        {error && <span role="alert">{error}</span>}
        {overwrite && <span role="alert">Replace the existing file “{overwrite}”?</span>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" onClick={() => port.postMessage(null)}>Cancel</button>
          <button type="submit">{overwrite ? "Replace" : save ? "Save" : "Open"}</button>
        </div>
      </form>
    </dialog>
  );
}
