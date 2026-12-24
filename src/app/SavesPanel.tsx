import { FloppyDisk, X } from "@phosphor-icons/react";
import React from "react";
import ms from "../ui/Modal/Modal.module.css";
import s from "./SavesPanel.module.css";
import { ActionButton } from "../ui/ActionButton";
import { useHostModal } from "../harness/use-host-modal";
import { formatBytes } from "../storage-manager";
import { DOES_NOT_FIT, deleteSave, explainSaveError, readSaves, saveGame, type Saves, type SavesRpc, type SaveSlot } from "./saves";

type Action = "save" | "load" | "delete";

const QUESTION: Record<Action, string> = {
  save: "Replace this save?",
  load: "Load this save? Anything since your last save is lost.",
  delete: "Delete this save?",
};
const ANSWER: Record<Action, string> = { save: "Replace", load: "Load", delete: "Delete" };
const WORKING: Record<Action, string> = { save: "Saving…", load: "Loading…", delete: "Deleting…" };

export interface SavesPanelProps {
  rpc: SavesRpc;
  /** Why the last load did not happen, shown when the panel opens for that reason. */
  notice: string | null;
  /** The game came from a file the page cannot open again by itself after the reload. */
  reopensFile: boolean;
  /** Reloads the page into the slot; rejects while the game is still untouched. */
  onLoad(slot: string): Promise<void>;
  onClose(): void;
}

export default function SavesPanel({ rpc, notice, reopensFile, onLoad, onClose }: SavesPanelProps): React.ReactElement {
  const [saves, setSaves] = React.useState<Saves | null>(null);
  const [asking, setAsking] = React.useState<{ slot: string; action: Action } | null>(null);
  const [working, setWorking] = React.useState<{ slot: string; action: Action } | null>(null);
  const [status, setStatus] = React.useState<{ text: string; error: boolean } | null>(notice ? { text: notice, error: true } : null);
  useHostModal("saves", true, { caption: "Saves" });

  const refresh = React.useCallback(async () => {
    try {
      setSaves(await readSaves(rpc));
    } catch (error) {
      setStatus({ text: explainSaveError(error), error: true });
    }
  }, [rpc]);
  React.useEffect(() => { void refresh(); }, [refresh]);

  const run = async (slot: SaveSlot, action: Action) => {
    setAsking(null);
    setStatus(null);
    setWorking({ slot: slot.slot, action });
    try {
      if (action === "save") await saveGame(rpc, slot.slot);
      else if (action === "delete") await deleteSave(rpc, slot.slot);
      else { await onLoad(slot.slot); return; }
      setStatus({ text: `${slot.label} ${action === "save" ? "saved" : "deleted"}.`, error: false });
    } catch (error) {
      const failed = { save: "Not saved.", load: "Not loaded.", delete: "Not deleted." }[action];
      setStatus({ text: `${failed} ${explainSaveError(error)}`, error: true });
    }
    await refresh();
    setWorking(null);
  };

  const actions = (slot: SaveSlot) => {
    const { saved } = slot;
    const button = (action: Action, label: string, disabled = false, ask = true) => (
      <ActionButton type="button" size="small" disabled={disabled || !!working} aria-label={`${label} ${slot.label}`}
        onClick={() => { if (ask) setAsking({ slot: slot.slot, action }); else void run(slot, action); }}>{label}</ActionButton>
    );
    if (!saved) return button("save", "Save here", false, false);
    return <>{button("load", "Load", !saved.compatible)}{button("save", "Save over")}{button("delete", "Delete")}</>;
  };

  return (
    <div data-host-keys className={ms["modal-overlay"]} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
      <div className={`${ms["modal-content"]} ${s.panel}`} role="dialog" aria-modal aria-label="Saves" tabIndex={-1}
        ref={(el) => { if (el && !el.contains(document.activeElement)) el.focus(); }} onClick={(e) => e.stopPropagation()}>
        <div className={ms["modal-header"]}>
          <h2>Saves</h2>
          <button className={ms["modal-close"]} aria-label="Close" onClick={onClose}><X size={16} aria-hidden /></button>
        </div>
        <div className={s.body}>
          {status && <p className={s.status} role="status" data-tone={status.error ? "error" : undefined}>{status.text}</p>}
          <ul className={s.slots}>
            {saves?.slots.map((slot) => {
              const { saved } = slot;
              const question = asking?.slot === slot.slot ? asking.action : null;
              return (
                <li key={slot.slot} className={s.slot}>
                  {saved?.picture
                    ? <img className={s.picture} src={saved.picture} alt="" />
                    : <span className={s.picture}><FloppyDisk size={24} aria-hidden /></span>}
                  <div className={s.text}>
                    <span className={s.name}>{slot.label}</span>
                    <span className={s.detail}>
                      {saved ? `${new Date(saved.createdAt).toLocaleString()} · ${formatBytes(saved.bytes + saved.chunkBytes)}` : "Empty"}
                    </span>
                    {saved && !saved.compatible && <span className={s.detail}>{DOES_NOT_FIT}</span>}
                    {question && <span className={s.question}>{QUESTION[question]}
                      {question === "load" && reopensFile && " The page reloads; then open the same game file again."}</span>}
                    <div className={s.actions}>
                      {working?.slot === slot.slot ? <span className={s.detail} role="status">{WORKING[working.action]}</span>
                        : question ? (
                          <>
                            <ActionButton type="button" size="small" variant="primary" autoFocus onClick={() => void run(slot, question)}>{ANSWER[question]}</ActionButton>
                            <ActionButton type="button" size="small" onClick={() => setAsking(null)}>Cancel</ActionButton>
                          </>
                        ) : actions(slot)}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          <p className={s.hint}>
            {saves && saves.storedBytes > 0 && `This game's saves take up ${formatBytes(saves.storedBytes)} in this browser. `}
            Experimental: an update of BottleShip can make old saves unusable, so keep saving in the game as well.
          </p>
        </div>
      </div>
    </div>
  );
}
