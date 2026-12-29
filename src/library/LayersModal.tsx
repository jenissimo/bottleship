import { X } from "@phosphor-icons/react";
import { hasOwnSaves, resolveLayers, switchLayer, wantedLayers, type ContentLayer, type LayerKind } from "@bottleship/formats/wgb/content-layers";
import React, { useEffect, useMemo, useState } from "react";
import { useHostModal } from "../harness/use-host-modal";
import { ActionButton, SectionHeading, SettingsRow, Toggle } from "../ui";
import ms from "../ui/Modal/Modal.module.css";
import { readLayerSettings, saveLayerChoice, type AddedGame, type LayerSettings } from "../wgb-library";
import s from "./LayersModal.module.css";

const SECTIONS: [LayerKind, string][] = [["patch", "Patches"], ["mod", "Mods"], ["language", "Languages"]];
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));

interface LayersModalProps {
  game: AddedGame;
  onClose: () => void;
  onSaved: () => void;
}

/** Which patches, mods and languages of a bundle the game starts with. */
export default function LayersModal({ game, onClose, onSaved }: LayersModalProps): React.ReactElement {
  const [settings, setSettings] = useState<LayerSettings | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useHostModal("layers", true, { caption: "Mods and languages", text: game.name });

  useEffect(() => {
    let current = true;
    readLayerSettings(game.key).then((read) => {
      if (!current) return;
      const layers = read.layers.map(({ layer }) => layer);
      setSettings(read);
      setChosen(wantedLayers(layers, read.chosen?.filter((id) => layers.some((layer) => layer.id === id))));
    }, (err) => { if (current) setError(`Cannot read the bundle: ${err?.message ?? err}`); });
    return () => { current = false; };
  }, [game.key]);

  const layers = useMemo(() => settings?.layers.map(({ layer }) => layer) ?? [], [settings]);
  const problems = useMemo(() => (settings ? resolveLayers(settings.files, settings.layers, chosen).problems : []), [settings, chosen]);
  const defaults = wantedLayers(layers);
  const titleOf = (id: string) => layers.find((layer) => layer.id === id)?.title ?? id;

  const save = async () => {
    setBusy(true);
    try {
      await saveLayerChoice(game.key, sameIds(chosen, defaults) ? null : chosen);
      onSaved();
      onClose();
    } catch (err: any) {
      setError(`Not saved: ${err?.message ?? err}`);
      setBusy(false);
    }
  };

  const row = (layer: ContentLayer) => {
    const facts = [
      layer.version && `Version ${layer.version}`,
      layer.required && "The game does not work without it",
      layer.requires?.length && `Needs ${layer.requires.map(titleOf).join(", ")}`,
      hasOwnSaves(layer) && "Own saves",
    ].filter(Boolean).join(" · ");
    return (
      <SettingsRow key={layer.id} title={layer.title} hint={<>
        {facts}
        {problems.filter((problem) => problem.layer === layer.id).map(({ text, refuse }) => (
          <span key={text} className={s.problem} data-refused={refuse || undefined}>{text}</span>
        ))}
      </>}>
        <Toggle label={layer.title} checked={chosen.includes(layer.id)} disabled={busy || layer.required}
          onChange={(on) => setChosen((ids) => switchLayer(layers, ids, layer.id, on))} />
      </SettingsRow>
    );
  };

  return (
    <div className={ms["modal-overlay"]} onClick={onClose} onKeyDown={(e) => { if (e.key === "Escape") onClose(); }}>
      <div className={`${ms["modal-content"]} ${s.panel}`} role="dialog" aria-modal aria-label="Mods and languages" tabIndex={-1}
        ref={(el) => { if (el && !el.contains(document.activeElement)) el.focus(); }} onClick={(e) => e.stopPropagation()}>
        <div className={ms["modal-header"]}>
          <h2>Mods and languages</h2>
          <button className={ms["modal-close"]} onClick={onClose} aria-label="Close"><X size={16} aria-hidden /></button>
        </div>
        <div className={s.body}>
          <p className={s.note}>
            {game.name}. The files of the game stay as they are, so everything here can be switched off again.
            {layers.some(hasOwnSaves) && " Each set of mods has its own saves, which start as a copy of the game's."}
          </p>
          {error && <p className={s.problem} data-refused role="alert">{error}</p>}
          {!settings && !error && <p className={s.note}>Reading the bundle…</p>}
          {SECTIONS.map(([kind, title]) => {
            const own = layers.filter((layer) => layer.kind === kind);
            return own.length > 0 && <section key={kind} className={s.section}><SectionHeading>{title}</SectionHeading>{own.map(row)}</section>;
          })}
        </div>
        <div className={s.footer}>
          <ActionButton disabled={busy || !settings || sameIds(chosen, defaults)} onClick={() => setChosen(defaults)}>
            Reset to default
          </ActionButton>
          <div className={s.footer__right}>
            <span className={s.note}>Applies at the next start</span>
            <ActionButton variant="primary" disabled={busy || !settings || problems.some(({ refuse }) => refuse)} onClick={() => void save()}>Save</ActionButton>
          </div>
        </div>
      </div>
    </div>
  );
}
