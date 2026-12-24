/**
 * The files winmm plays: what the names given to PlaySound stand for, and reading a whole
 * media file for PlaySound and MCI.
 */
import { Logger, LogCategory } from "../core/logger";
import { System } from "../core/system";
import { expandEnvironmentString } from "./kernel32/environment";
import { imageSearchDirectories } from "./kernel32/process/process";

export const SND_APPLICATION = 0x80;
export const SND_ALIAS = 0x10000;
export const SND_FILENAME = 0x20000;

const GENERIC_READ = 0x80000000;
const OPEN_EXISTING = 3;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const READ_CHUNK = 4 * 1024 * 1024;

const SOUND_SCHEMES = "AppEvents\\Schemes\\Apps";

/** The system sounds that SND_ALIAS_ID names by two characters (the sndAlias macro). */
const ALIAS_IDS: Record<string, string> = {
    "S*": "SystemAsterisk", "S?": "SystemQuestion", "SH": "SystemHand", "SE": "SystemExit",
    "SS": "SystemStart", "SW": "SystemWelcome", "S!": "SystemExclamation", "SD": "SystemDefault",
};

export function soundAliasOfId(id: number): string {
    return ALIAS_IDS[String.fromCharCode(id & 0xff, (id >>> 8) & 0xff)] ?? "";
}

/** The file that the user's sound scheme gives an event, null when it has none. */
export function soundAliasPath(alias: string, application = false): string | null {
    const system = System.getInstance();
    const program = system.executablePath.replace(/^.*[\\/]/, "").replace(/\.[^.]*$/, "");
    for (const scheme of application ? [program, ".Default"] : [".Default"]) {
        const key = system.registry.open("HKCU", `${SOUND_SCHEMES}\\${scheme}\\${alias}\\.Current`);
        const file = key && system.registry.getValue(key, "")?.data;
        if (typeof file !== "string" || !file) continue;
        const environment = [...system.process?.environment ?? []];
        const path = soundFilePath(expandEnvironmentString(file, name =>
            environment.find(([key]) => key.toUpperCase() === name)?.[1]));
        if (path) return path;
    }
    return null;
}

/** Finds a file as SearchPath(NULL, name, ".wav") does. */
function soundFilePath(name: string): string | null {
    const system = System.getInstance(), vfs = system.fileSystem;
    const path = name.trim().replace(/\//g, "\\");
    if (!path) return null;
    const names = /\.[^\\.]*$/.test(path) ? [path] : [path, `${path}.wav`];
    const directories = /[\\:]/.test(path) ? [""] : imageSearchDirectories(system);
    for (const directory of directories) for (const file of names) {
        const full = vfs.resolvePath(directory + file);
        if (vfs.getFileSize(full) > 0) return full;
    }
    return null;
}

/** A name without SND_ALIAS or SND_FILENAME is an event first and a file second. */
export function namedSoundPath(name: string, flags: number): string | null {
    const alias = flags & SND_FILENAME ? null : soundAliasPath(name, (flags & SND_APPLICATION) !== 0);
    return alias ?? (flags & SND_ALIAS ? null : soundFilePath(name));
}

export async function readMediaFile(path: string): Promise<Uint8Array | null> {
    const cached = readMediaFileSync(path);
    if (cached) return cached;
    try {
        const vfs = System.getInstance().fileSystem;
        const size = vfs.getFileSize(path);
        if (size <= 0 || size > MAX_FILE_BYTES) {
            Logger.warn(LogCategory.SYSTEM, `winmm: invalid file size ${size} for "${path}"`);
            return null;
        }
        const handle = await vfs.open(path, GENERIC_READ, OPEN_EXISTING);
        return handle && await vfs.read(handle, size);
    } catch (e) {
        Logger.error(LogCategory.SYSTEM, `winmm: read "${path}" failed: ${e}`);
        return null;
    }
}

/** Null also when the bytes cannot be had without waiting. */
export function readMediaFileSync(path: string): Uint8Array | null {
    try {
        const vfs = System.getInstance().fileSystem;
        const size = vfs.getFileSize(path);
        if (size <= 0 || size > MAX_FILE_BYTES) return null;
        const handle = vfs.openSync(path, GENERIC_READ, OPEN_EXISTING);
        if (!handle) return null;
        const out = new Uint8Array(size);
        for (let done = 0; done < size;) {
            const chunk = vfs.readSync(handle, Math.min(size - done, READ_CHUNK));
            if (!chunk || chunk.length === 0) return null;
            out.set(chunk, done);
            done += chunk.length;
        }
        return out;
    } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `winmm: sync read "${path}" failed: ${e}`);
        return null;
    }
}
