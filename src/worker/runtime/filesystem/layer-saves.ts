/**
 * The player's files when the content layers of a game change (docs/wgb-layers.md).
 *
 * A set of mods starts with a copy of the game's saves. And a file that the game has written belongs
 * to the version of the file that was below it: when the layers change that version, the written file
 * waits in set-aside/ until its version is used again. Nothing of the player's is ever deleted.
 */
import { Logger, LogCategory } from "../../core/logger";
import {
    getContainerDir, LAYER_STATE_FILE, PERSISTENT_DIRS, PERSISTENT_ROOT_FILES, removeContainer, SET_ASIDE_DIR,
} from "./container-store";
import { OVERLAY_JOURNAL_FILE } from "./overlay-journal";

/** In a save folder whose copy is not complete. */
const UNFINISHED_COPY = "unfinished-copy";

const isMissing = (error: unknown) => (error as DOMException)?.name === "NotFoundError";
const entriesOf = (folder: FileSystemDirectoryHandle) =>
    (folder as unknown as { entries(): AsyncIterableIterator<[string, FileSystemFileHandle | FileSystemDirectoryHandle]> }).entries();

async function copyFile(from: FileSystemFileHandle, to: FileSystemDirectoryHandle, name: string): Promise<void> {
    const target = await (await to.getFileHandle(name, { create: true })).createWritable();
    await (await from.getFile()).stream().pipeTo(target);
}

async function copyFolder(from: FileSystemDirectoryHandle, to: FileSystemDirectoryHandle): Promise<void> {
    for await (const [name, entry] of entriesOf(from)) {
        if (entry.kind === "file") await copyFile(entry, to, name);
        else await copyFolder(entry, await to.getDirectoryHandle(name, { create: true }));
    }
}

/** Gives the save folder `to` the saves and settings of `from`, once. `onCopy` is called when there is something to do. */
export async function copySavesOnce(from: string, to: string, onCopy: () => void): Promise<void> {
    const existing = await getContainerDir(to, false);
    if (existing) {
        const names = new Set<string>();
        for await (const [name] of entriesOf(existing)) names.add(name);
        if (names.size && !names.has(UNFINISHED_COPY)) return;
        await removeContainer(to);
    }
    const source = await getContainerDir(from, false);
    if (!source) return;
    onCopy();
    try {
        const target = (await getContainerDir(to, true))!;
        await target.getFileHandle(UNFINISHED_COPY, { create: true });
        for await (const [name, entry] of entriesOf(source)) {
            if (entry.kind === "directory") {
                if (PERSISTENT_DIRS.includes(name)) await copyFolder(entry, await target.getDirectoryHandle(name, { create: true }));
            } else if (PERSISTENT_ROOT_FILES.includes(name) || name === OVERLAY_JOURNAL_FILE) await copyFile(entry, target, name);
        }
        await target.removeEntry(UNFINISHED_COPY);
    } catch (error) {
        throw new Error(`The saves of the game could not be copied for these mods: ${(error as Error).message}`, { cause: error });
    }
}

export interface SetAsideFile {
    path: string;
    /** The version that was below it. */
    below: string;
    shadowed: boolean;
    times?: [creation: string, access: string, write: string];
}

interface LayerState {
    /** The version below, for every path where the last start had another one than the bundle's own. */
    below: Record<string, string>;
    /** By the name in set-aside/. */
    aside: Record<string, SetAsideFile>;
}

/** The files that the game has written, by overlay key. */
export interface WrittenFiles {
    hasFile(key: string): boolean;
    describeFile(key: string): Omit<SetAsideFile, "below">;
    moveOut(key: string, to: FileSystemDirectoryHandle, name: string): Promise<void>;
    moveIn(file: SetAsideFile, from: FileSystemDirectoryHandle, name: string): Promise<void>;
}

async function readState(container: FileSystemDirectoryHandle): Promise<LayerState> {
    try {
        const file = await (await container.getFileHandle(LAYER_STATE_FILE)).getFile();
        // An empty file is one whose first write was interrupted.
        const { below = {}, aside = {} } = JSON.parse(await file.text() || "{}") as Partial<LayerState>;
        return { below, aside };
    } catch (error) {
        if (!isMissing(error)) Logger.warn(LogCategory.SYSTEM, `OPFS: ${LAYER_STATE_FILE} is not readable: ${error}`);
        return { below: {}, aside: {} };
    }
}

async function writeState(container: FileSystemDirectoryHandle, state: LayerState): Promise<void> {
    if (!Object.keys(state.below).length && !Object.keys(state.aside).length) {
        try { await container.removeEntry(LAYER_STATE_FILE); }
        catch (error) { if (!isMissing(error)) throw error; }
        return;
    }
    const writer = await (await container.getFileHandle(LAYER_STATE_FILE, { create: true })).createWritable();
    await writer.write(JSON.stringify(state));
    await writer.close();
}

/**
 * Puts the written files aside whose version below has changed since the last start, brings back those
 * that belong to the version that is there now, and returns the paths of the former. `own` has the
 * bundle's own version for every path that the active layers change, `now` tells the one in use.
 *
 * The state is written before the files that it names are moved, so a start that is interrupted
 * anywhere is finished by the next one, whichever layers that one has.
 */
export async function settleWrittenFiles(
    container: FileSystemDirectoryHandle, files: WrittenFiles, own: ReadonlyMap<string, string>, now: (key: string) => string,
): Promise<string[]> {
    const { below, aside } = await readState(container);
    const before = (key: string) => below[key] ?? own.get(key) ?? now(key);
    const outdated = [...new Set([...own.keys(), ...Object.keys(below)])].filter(key => before(key) !== now(key) && files.hasFile(key));
    const next = Object.fromEntries([...own].flatMap(([key, version]) => version === now(key) ? [] : [[key, now(key)]]));
    let written = JSON.stringify({ below, aside });
    const write = async (state: LayerState) => {
        const text = JSON.stringify(state);
        if (text !== written) await writeState(container, state);
        written = text;
    };

    if (outdated.length || Object.keys(aside).length) {
        const folder = await container.getDirectoryHandle(SET_ASIDE_DIR, { create: true });
        const stored = new Set<string>();
        for await (const [name] of entriesOf(folder)) stored.add(name);
        for (const name of Object.keys(aside)) if (!stored.has(name)) delete aside[name];

        let last = Math.max(0, ...[...stored].map(Number).filter(Number.isSafeInteger));
        const leaving = outdated.map(key => {
            const name = `${++last}`;
            aside[name] = { ...files.describeFile(key), below: before(key) };
            return { key, name };
        });
        await write({ below, aside });
        for (const { key, name } of leaving) await files.moveOut(key, folder, name);
        await write({ below: next, aside });

        // The names are numbers, which an object lists in ascending order: the newest first.
        for (const name of Object.keys(aside).reverse()) {
            const file = aside[name]!, key = file.path.toLowerCase();
            if (file.below !== now(key) || files.hasFile(key)) continue;
            await files.moveIn(file, folder, name);
            delete aside[name];
        }
        await write({ below: next, aside });
        return leaving.map(({ name }) => aside[name]!.path);
    }
    await write({ below: next, aside });
    return [];
}
