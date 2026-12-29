import { LogCategory, Logger } from "../../core/logger";
import { ansiAndWide, fail, type SharedExports } from "../guest";
import { INVALID_NAME, INVALID_PARAMETER, NOT_A_DIRECTORY, settle, type FileGuest } from "./file-guest";
import { giveName, isDriveRoot, readName } from "./names";

const createDirectory = (wide: boolean) => (guest: FileGuest, name: number): number => {
    const path = readName(guest, name, wide);
    if (path === undefined) return 0;
    const result = guest.files.createDirectorySync(path);
    Logger.log(LogCategory.KERNEL32, `CreateDirectory("${path}") -> ${result.ok ? "OK" : result.error}`);
    return result.ok ? 1 : fail(guest, result.error);
};

const removeDirectory = (wide: boolean) => (guest: FileGuest, name: number): number => {
    const path = readName(guest, name, wide);
    if (path === undefined) return 0;
    return settle(guest, guest.files.removeDirectory(path).then(result => {
        Logger.log(LogCategory.KERNEL32, `RemoveDirectory("${path}") -> ${result.ok ? "OK" : result.error}`);
        return result.ok ? 0 : result.error;
    }));
};

const getCurrentDirectory = (wide: boolean) => (guest: FileGuest, capacity: number, buffer: number): number => {
    const path = guest.files.currentDir;
    return giveName(guest, buffer, capacity, isDriveRoot(path) ? path : path.replace(/\\$/, ""), wide);
};

const setCurrentDirectory = (wide: boolean) => (guest: FileGuest, name: number): number => {
    const { files } = guest, path = readName(guest, name, wide, name === 0 ? INVALID_PARAMETER : INVALID_NAME);
    if (path === undefined) return 0;
    const done = files.setCurrentDirectory(path);
    Logger.log(LogCategory.KERNEL32, `SetCurrentDirectory("${path}") -> ${done ? files.currentDir : "FALSE"}`);
    return done ? 1 : fail(guest, files.fileExists(path) ? NOT_A_DIRECTORY : files.missingError(files.resolvePath(path)));
};

export const DIRECTORY_EXPORTS: SharedExports<FileGuest> = {
    ...ansiAndWide<FileGuest>("CreateDirectory", "pp:u", createDirectory),
    ...ansiAndWide<FileGuest>("RemoveDirectory", "p:u", removeDirectory),
    ...ansiAndWide<FileGuest>("GetCurrentDirectory", "up:u", getCurrentDirectory),
    ...ansiAndWide<FileGuest>("SetCurrentDirectory", "p:u", setCurrentDirectory),
};
