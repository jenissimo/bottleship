import { DownloadSimple, Trash, X } from "@phosphor-icons/react";
import { hasOwnSaves, resolveLayers, switchLayer, wantedLayers, type ContentLayer, type LayerKind, type LoadedLayer } from "@bottleship/formats/wgb/content-layers";
import React, { useEffect, useMemo, useState } from "react";
import { useHostModal } from "../harness/use-host-modal";
import { downloadBlob, pickFile, SettingsIconBtn } from "../settings/SettingsIconBtn";
import { ActionButton, SectionHeading, SettingsRow, Toggle } from "../ui";
import ms from "../ui/Modal/Modal.module.css";
import { addLayerFile, readLayerSettings, removeAddedLayers, saveLayerChoice, type AddedGame, type LayerSettings } from "../wgb-library";
import { getLayerFile } from "../worker/runtime/filesystem/layer-files";
import s from "./LayersModal.module.css";
import { readModFolder, readModZip, type ModFiles } from "./mod-files";
import NewLayer from "./NewLayer";

const SECTIONS: [LayerKind, string][] = [["patch", "Patches"], ["mod", "Mods"], ["language", "Languages"]];
const supportsDirPicker = "showDirectoryPicker" in window;
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));

interface LayersModalProps {
  game: AddedGame;
  onClose: () => void;
  onSaved: () => void;
}

/** Which patches, mods and languages the game starts with, and where new ones are added. */
export default function LayersModal({ game, onClose, onSaved }: LayersModalProps): React.ReactElement {
  const [settings, setSettings] = useState<LayerSettings | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [mod, setMod] = useState<ModFiles | null>(null);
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

  const attempt = async (failure: string, work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (err: any) {
      // The player has closed the browser's own dialog.
      if (err?.name !== "AbortError") setError(`${failure}: ${err?.message ?? err}`);
    }
    setBusy(false);
  };

  const save = () => attempt("Not saved", async () => {
    await saveLayerChoice(game.key, sameIds(chosen, defaults) ? null : chosen);
    onSaved();
    onClose();
  });

  const added = async (id: string) => {
    const read = await readLayerSettings(game.key);
    setSettings(read);
    setMod(null);
    setChosen((ids) => switchLayer(read.layers.map(({ layer }) => layer), ids.filter((other) => other !== id), id, true));
    onSaved();
  };

  const chooseFile = async () => {
    const file = await pickFile(".wgbl,.zip");
    if (file) await attempt("Not added", async () => {
      if (/\.wgbl$/i.test(file.name)) await added(await addLayerFile(game.key, settings!, file));
      else setMod(await readModZip(file));
    });
  };

  const chooseFolder = () => attempt("Not added", async () => {
    setMod(await readModFolder(await (window as any).showDirectoryPicker({ mode: "read", id: "bottleship-mod" })));
  });

  const remove = (layer: ContentLayer) => {
    if (!confirm(`Remove "${layer.title}" from ${game.name}? Saves that were made with it stay in this browser.`)) return;
    void attempt("Not removed", async () => {
      await removeAddedLayers(game.key, layer.id);
      setSettings(await readLayerSettings(game.key));
      setChosen((ids) => switchLayer(layers, ids, layer.id, false));
      onSaved();
    });
  };

  const row = ({ layer, broken }: LoadedLayer) => {
    const on = chosen.includes(layer.id);
    const facts = [
      layer.version && `Version ${layer.version}`,
      layer.required && "The game does not work without it",
      layer.requires?.length && `Needs ${layer.requires.map(titleOf).join(", ")}`,
      hasOwnSaves(layer) && broken === undefined && "Own saves",
    ].filter(Boolean).join(" · ");
    return (
      <SettingsRow key={layer.id} title={layer.title} hint={<>
        {facts}
        {problems.filter((problem) => problem.layer === layer.id).map(({ text, refuse }) => (
          <span key={text} className={s.problem} data-refused={refuse || undefined}>{text}</span>
        ))}
        {broken !== undefined && !on && <span className={s.problem}>Cannot be used: {broken}</span>}
      </>}>
        <div className={s.tools}>
          {settings?.added.includes(layer.id) && <>
            <SettingsIconBtn icon={DownloadSimple} title={`Save "${layer.title}" as a file to share`} disabled={busy}
              onClick={() => void attempt("Not saved", async () => downloadBlob(await getLayerFile(game.key, layer.id), `${layer.id}.wgbl`))} />
            <SettingsIconBtn icon={Trash} title={`Remove "${layer.title}"`} danger disabled={busy} onClick={() => remove(layer)} />
          </>}
          <Toggle label={layer.title} checked={on} disabled={busy || layer.required || (broken !== undefined && !on)}
            onChange={(wanted) => setChosen((ids) => switchLayer(layers, ids, layer.id, wanted))} />
        </div>
      </SettingsRow>
    );
  };

  return (
    <div className={ms["modal-overlay"]} onClick={mod ? undefined : onClose} onKeyDown={(e) => { if (e.key === "Escape") onClose(); }}>
      <div className={`${ms["modal-content"]} ${s.panel}`} role="dialog" aria-modal aria-label="Mods and languages" tabIndex={-1}
        ref={(el) => { if (el && !el.contains(document.activeElement)) el.focus(); }} onClick={(e) => e.stopPropagation()}>
        <div className={ms["modal-header"]}>
          <h2>Mods and languages</h2>
          <button className={ms["modal-close"]} onClick={onClose} aria-label="Close"><X size={16} aria-hidden /></button>
        </div>
        {mod && settings ? (
          <NewLayer gameKey={game.key} settings={settings} chosen={chosen} mod={mod} onBack={() => setMod(null)} onAdded={added} />
        ) : <>
          <div className={s.body}>
            <p className={s.note}>
              {game.name}. The files of the game stay as they are, so everything here can be switched off again.
              {layers.some(hasOwnSaves) && " Each set of mods has its own saves, which start as a copy of the game's."}
            </p>
            {error && <p className={s.problem} data-refused role="alert">{error}</p>}
            {!settings && !error && <p className={s.note}>Reading the bundle…</p>}
            {SECTIONS.map(([kind, title]) => {
              const own = settings?.layers.filter(({ layer }) => layer.kind === kind) ?? [];
              return own.length > 0 && <section key={kind} className={s.section}><SectionHeading>{title}</SectionHeading>{own.map(row)}</section>;
            })}
            {settings && <section className={s.section}>
              <SectionHeading>Add</SectionHeading>
              <p className={s.note}>A .wgbl file that somebody shared, or the files of a mod, a patch or a language in a ZIP or a folder.</p>
              <div className={s.buttons}>
                <ActionButton disabled={busy} onClick={() => void chooseFile()}>Choose file…</ActionButton>
                <ActionButton disabled={busy || !supportsDirPicker} title={supportsDirPicker ? undefined : "Folder picking needs a Chromium browser"}
                  onClick={() => void chooseFolder()}>Choose folder…</ActionButton>
              </div>
            </section>}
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
        </>}
      </div>
    </div>
  );
}
