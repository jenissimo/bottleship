import React, { useEffect, useRef, useState } from "react";
import type { HelpTopic } from "../worker/modules/user32/winhelp";

export function WinHelp({ topics, close }: { topics: HelpTopic[]; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, search] = useState("");
  const [current, select] = useState(0);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  const needle = query.trim().toLowerCase();
  const matches = topics.map((t, i) => ({ ...t, i })).filter(t => !needle ||
    t.title.toLowerCase().includes(needle) || t.text.toLowerCase().includes(needle));
  const shown = matches.find(t => t.i === current) ?? matches[0];
  return <dialog ref={dialog} data-host-keys="" aria-label="Help" onCancel={close}
    style={{ width: "min(46rem, 90vw)", borderRadius: 8, padding: 18, colorScheme: "light dark" }}>
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: 12 }}>
      <input type="search" aria-label="Search help" placeholder="Search help" value={query}
        onChange={e => { search(e.target.value); select(0); }} />
      <button onClick={close}>Close</button>
      <select aria-label="Help topics" value={shown?.i ?? ""} onChange={e => select(Number(e.target.value))}
        style={{ gridColumn: "1 / -1", width: "100%" }}>
        {matches.map(t => <option key={t.i} value={t.i}>{t.title}</option>)}
      </select>
      <article key={shown?.i} tabIndex={0} style={{ gridColumn: "1 / -1", height: "55vh", overflow: "auto",
        whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.5, textAlign: "left", userSelect: "text" }}>
        {shown?.text ?? "No matching help topics"}
      </article>
    </div>
  </dialog>;
}
