import { joinGuestPath, nameList, type LayerKind } from "@bottleship/formats/wgb/content-layers";
import { commonFolders, foldersOf, guessPlace, layerIdFor, ownWindowsDlls } from "@bottleship/formats/wgb/layer-build";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { formatBytes } from "../storage-manager";
import { ActionButton, SettingsRow, Toggle } from "../ui";
import type { LayerSettings } from "../wgb-library";
import { LANGUAGE_PRESETS } from "../wizard/language-presets";
import s from "./LayersModal.module.css";
import { createLayerFile, gameBelow, type ModFiles } from "./mod-files";

const MAX_SUGGESTED_FOLDERS = 300;
const windowsPath = (path: string) => `C:\\${path.replaceAll("/", "\\")}`;

interface NewLayerProps {
  gameKey: string;
  settings: LayerSettings;
  chosen: string[];
  mod: ModFiles;
  onBack: () => void;
  onAdded: (id: string) => Promise<void>;
}

/** Makes a layer of the files of a mod: what it is, and where in the game its files go. */
export default function NewLayer({ gameKey, settings, chosen, mod, onBack, onAdded }: NewLayerProps): React.ReactElement {
  const paths = useMemo(() => [...mod.files.keys()], [mod]);
  const game = useMemo(() => gameBelow(settings, chosen), [settings, chosen]);
  const guess = useMemo(() => guessPlace(paths, game, settings.program), [paths, game, settings.program]);
  const wrappers = useMemo(() => commonFolders(paths), [paths]);
  const gameFolders = useMemo(() => [...foldersOf([...game.values()].map(({ path }) => path))], [game]);
  const [form, setForm] = useState({
    title: mod.name, version: "", kind: "mod" as LayerKind, from: guess.from, dir: guess.dir, exe: "", args: "", locale: "", ownSaves: true, ownDlls: true,
  });
  const [percent, setPercent] = useState<number | null>(null);
  const [error, setError] = useState("");
  const stop = useRef<AbortController | null>(null);
  useEffect(() => () => stop.current?.abort(), []);
  const change = (values: Partial<typeof form>) => setForm((old) => ({ ...old, ...values }));

  const title = form.title.trim(), id = layerIdFor(title, form.kind), rival = settings.layers.find(({ layer }) => layer.id === id)?.layer;
  const typed = form.dir.trim().replaceAll("\\", "/").replace(/^c:(?=\/|$)/i, "").replace(/^\/+|\/+$/g, "");
  const dir = typed && gameFolders.find((folder) => folder.toLowerCase() === typed.toLowerCase());
  const { brought, replaced, bytes } = useMemo(() => {
    const prefix = form.from && `${form.from}/`, inside = paths.filter((path) => path.startsWith(prefix));
    const brought = inside.map((path) => path.slice(prefix.length));
    return {
      brought, bytes: inside.reduce((sum, path) => sum + mod.files.get(path)!.uncompressedSize, 0),
      replaced: dir === undefined ? [] : brought.filter((path) => game.has(joinGuestPath(dir, path).toLowerCase())),
    };
  }, [paths, mod, form.from, dir, game]);
  const programs = brought.filter((path) => /\.exe$/i.test(path)), example = replaced[0] ?? brought[0]!, busy = percent !== null;
  const dlls = dir === undefined ? [] : ownWindowsDlls(brought, dir, form.exe ? joinGuestPath(dir, form.exe) : settings.program);

  const add = async () => {
    const control = stop.current = new AbortController();
    setPercent(0);
    setError("");
    try {
      await createLayerFile(gameKey, settings, game, {
        id, title, kind: form.kind, version: form.version.trim() || undefined, dir,
        exe: form.exe || undefined, args: form.args.trim() || undefined,
        saves: form.kind === "mod" && !form.ownSaves ? "shared" : undefined,
        appDirDlls: dlls.length && form.ownDlls ? dlls : undefined,
        locale: form.kind === "language" ? LANGUAGE_PRESETS.find((preset) => preset.id === form.locale)?.v : undefined,
      }, mod, form.from, setPercent, control.signal);
      await onAdded(id);
    } catch (err: any) {
      if (control.signal.aborted) return;
      setError(`Not added: ${err?.message ?? err}`);
      setPercent(null);
    }
  };

  const field = (label: string, control: React.ReactNode, hint?: React.ReactNode) => (
    <label className={s.field}>
      <span className={s.field__label}>{label}</span>
      {control}
      {hint && <span className={s.field__hint}>{hint}</span>}
    </label>
  );

  return (
    <>
      <div className={s.body}>
        <fieldset className={s.form} disabled={busy}>
          {field("Name", <input value={form.title} maxLength={100} onChange={(e) => change({ title: e.target.value })} />,
            rival && `Takes the place of "${rival.title}", which is there already.`)}
          <div className={s.pair}>
            {field("Kind", (
              <select value={form.kind} onChange={(e) => change({ kind: e.target.value as LayerKind })}>
                <option value="mod">Mod</option>
                <option value="patch">Patch</option>
                <option value="language">Language</option>
              </select>
            ))}
            {field("Version", <input value={form.version} maxLength={40} placeholder="(none)" onChange={(e) => change({ version: e.target.value })} />)}
          </div>
          {wrappers.length > 0 && field("Files to take", (
            <select value={form.from} onChange={(e) => change({ from: e.target.value, exe: "" })}>
              <option value="">Everything, with the folder {wrappers[0]}</option>
              {wrappers.map((folder) => <option key={folder} value={folder}>What is in {folder}</option>)}
            </select>
          ))}
          {field("Folder of the game that they go into", (
            <>
              <input value={form.dir} list="layer-folders" placeholder="C:\" spellCheck={false} onChange={(e) => change({ dir: e.target.value })} />
              <datalist id="layer-folders">
                {gameFolders.filter((folder) => folder.split("/").length <= 3).slice(0, MAX_SUGGESTED_FOLDERS).map((folder) => <option key={folder} value={folder} />)}
              </datalist>
            </>
          ), dir === undefined
            ? <span className={s.problem} data-refused>The game has no folder {windowsPath(typed)}</span>
            : <>{joinGuestPath(form.from, example)} becomes {windowsPath(joinGuestPath(dir, example))}</>)}
          {programs.length > 0 && field("Program to start", (
            <select value={form.exe} onChange={(e) => change({ exe: e.target.value })}>
              <option value="">The one of the game</option>
              {programs.map((path) => <option key={path} value={path}>{path}</option>)}
            </select>
          ))}
          {field("Arguments to add", <input value={form.args} placeholder="(none)" spellCheck={false} onChange={(e) => change({ args: e.target.value })} />)}
          {form.kind === "language" && field("Language for non-Unicode programs", (
            <select value={form.locale} onChange={(e) => change({ locale: e.target.value })}>
              <option value="">The one of the game</option>
              {LANGUAGE_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
            </select>
          ))}
        </fieldset>
        {dlls.length > 0 && (
          <SettingsRow title={`Use its ${dlls.join(", ")}`} hint="Many mods get into the game this way. Switch this off if the game does not start with it.">
            <Toggle label={`Use its ${dlls.join(", ")}`} checked={form.ownDlls} disabled={busy} onChange={(ownDlls) => change({ ownDlls })} />
          </SettingsRow>
        )}
        {form.kind === "mod" && (
          <SettingsRow title="Own saves" hint="They start as a copy of the game's. Switch this off for a mod that changes only pictures or sounds.">
            <Toggle label="Own saves" checked={form.ownSaves} disabled={busy} onChange={(ownSaves) => change({ ownSaves })} />
          </SettingsRow>
        )}
        <p className={s.summary}>
          {brought.length} {brought.length === 1 ? "file" : "files"}, {formatBytes(bytes)}.{" "}
          {replaced.length ? `Replaces files of the game: ${nameList(replaced)}.` : "Replaces no file of the game. If it should, the folder is not the right one."}
        </p>
      </div>
      <div className={s.footer}>
        {error && <p className={s.problem} data-refused role="alert">{error}</p>}
        <ActionButton disabled={busy} onClick={onBack}>Back</ActionButton>
        <div className={s.footer__right}>
          {busy && <span className={s.note} role="status">Adding… {percent}%</span>}
          <ActionButton variant="primary" disabled={busy || !title || dir === undefined} onClick={() => void add()}>Add</ActionButton>
        </div>
      </div>
    </>
  );
}
