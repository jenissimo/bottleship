/**
 * GetOpenFileName, GetSaveFileName and GetFileTitle. The page draws the dialog. The files that it shows, the
 * names that it takes and the answer to the program are here. A hook is not called and a template adds no
 * controls: every dialog of an MFC program has a hook, and the answer is useful without it.
 */
import { openFileDialog, type FileDialogChoice, type FileDialogState } from "../../runtime/dialog-bridge";
import type { VirtualFileSystem } from "../../runtime/filesystem/vfs";
import { ansiAndWide, encodeText, readText, writeText, type Guest, type GuestMemory, type SharedExports } from "../guest";
import { struct } from "../struct";

export interface DialogGuest extends Guest {
    readonly files: VirtualFileSystem;
    /** What CommDlgExtendedError answers to a thread. */
    readonly dialogErrors: { get(thread: number): number | undefined; set(thread: number, error: number): unknown };
    /** The calling thread waits for `work`, which resolves to what the function answers. Returns PARKED. */
    park(work: Promise<number>): number;
}

const CDERR_STRUCTSIZE = 1, CDERR_INITIALIZATION = 2, FNERR_INVALIDFILENAME = 0x3002, FNERR_BUFFERTOOSMALL = 0x3003;
const OFN_READONLY = 1, OFN_OVERWRITEPROMPT = 2, OFN_HIDEREADONLY = 4, OFN_NOCHANGEDIR = 8, OFN_ALLOWMULTISELECT = 0x200;
const OFN_EXTENSIONDIFFERENT = 0x400, OFN_PATHMUSTEXIST = 0x800, OFN_FILEMUSTEXIST = 0x1000, OFN_EXPLORER = 0x80000;

/** Windows 2000 has added the last three fields. A program gives the size with them or without. */
const OPENFILENAME = struct({
    lStructSize: "u32", hwndOwner: "ptr", hInstance: "ptr", lpstrFilter: "ptr", lpstrCustomFilter: "ptr", nMaxCustFilter: "u32",
    nFilterIndex: "u32", lpstrFile: "ptr", nMaxFile: "u32", lpstrFileTitle: "ptr", nMaxFileTitle: "u32", lpstrInitialDir: "ptr",
    lpstrTitle: "ptr", Flags: "u32", nFileOffset: "u16", nFileExtension: "u16", lpstrDefExt: "ptr", lCustData: "ptr", lpfnHook: "ptr",
    lpTemplateName: "ptr", pvReserved: "ptr", dwReserved: "u32", FlagsEx: "u32",
});

interface Filter { readonly label: string; readonly pattern: string }

/** Pairs of texts, up to an empty one. */
function readFilters(memory: GuestMemory, address: number, wide: boolean): Filter[] {
    const unit = wide ? 2 : 1, texts: string[] = [];
    for (let at = address; at !== 0;) {
        const text = readText(memory, at, wide);
        if (!text) break;
        texts.push(text);
        while ((wide ? memory.u16(at) : memory.u8(at)) !== 0) at += unit;
        at += unit;
    }
    return Array.from({ length: texts.length >> 1 }, (_, i) => ({ label: texts[2 * i]!, pattern: texts[2 * i + 1]! }));
}

const lengthOf = (text: string, wide: boolean): number => encodeText(text, wide).length / (wide ? 2 : 1) - 1;
const folderOf = (path: string): string => path.slice(0, path.lastIndexOf("\\") + 1);
const extensionOf = (name: string): string | undefined => /\.([^.\\]*)$/.exec(name)?.[1]!.toLowerCase();
const hasWildcard = (name: string): boolean => /[*?]/.test(name);
const isName = (name: string): boolean => name !== "" && !/[<>|"*?:\x00-\x1f]|^\\\\/.test(name.replace(/^[a-z]:/i, "")) &&
    !/(?:^|[\\/])(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.[^\\/]*)?$/i.test(name);

/** What the user has typed: a name, or several ones in quotes where the program allows it. */
const namesIn = (typed: string, multiple: boolean): string[] =>
    multiple && typed.includes("\"") ? Array.from(typed.matchAll(/"([^"]+)"/g), ([, name]) => name!) : [typed];

/** The default extension of the program, or that of the filter in its place, unless the name has one that the dialog knows. */
function withExtension(path: string, defaultExtension: string, filters: readonly Filter[], filter: Filter | undefined): string {
    const extension = extensionOf(path), masks = (from?: Filter) => from?.pattern.toLowerCase().split(";") ?? [];
    const known = extension !== undefined && (extension === defaultExtension.toLowerCase() || masks(filter).some(mask => mask === "*.*" || mask === "*") ||
        filters.some(each => masks(each).some(mask => extensionOf(mask) === extension)));
    const added = extensionOf(masks(filter)[0] ?? "");
    const extended = `${path}.${added && !hasWildcard(added) ? added : defaultExtension}`;
    return known || extended.endsWith(".") ? path : extended;
}

const fileDialog = (save: boolean) => (wide: boolean) => (guest: DialogGuest, address: number): number => {
    const { memory, files, dialogErrors } = guest, thread = guest.kernel.getCurrentThreadId(), unit = wide ? 2 : 1;
    const end = (error: number, result = 0): number => {
        dialogErrors.set(thread, error);
        return result;
    };
    if (address === 0) return end(CDERR_INITIALIZATION);
    const at = OPENFILENAME[memory.pointerSize], size = memory.readable(address, 4) ? memory.u32(address) : 0;
    if ((size !== at.pvReserved && size !== at.size) || !memory.writable(address, size)) return end(CDERR_STRUCTSIZE);

    const text = (field: "lpstrInitialDir" | "lpstrTitle" | "lpstrDefExt"): string | undefined => {
        const from = memory.pointer(address + at[field]);
        return from === 0 ? undefined : readText(memory, from, wide);
    };
    const buffer = memory.pointer(address + at.lpstrFile), capacity = memory.u32(address + at.nMaxFile);
    const title = memory.pointer(address + at.lpstrFileTitle), titleCapacity = title && memory.u32(address + at.nMaxFileTitle);
    const admitted = () => memory.writable(address, size) && (buffer === 0 || memory.writable(buffer, capacity * unit)) &&
        (titleCapacity === 0 || memory.writable(title, titleCapacity * unit));
    if (capacity === 0 || !admitted()) return end(CDERR_INITIALIZATION);
    const given = (buffer && readText(memory, buffer, wide, capacity)) || "", initial = given.slice(folderOf(given).length);
    if (/[<>|"]/.test(given)) return end(FNERR_INVALIDFILENAME);

    const flags = memory.u32(address + at.Flags), multiple = (flags & OFN_ALLOWMULTISELECT) !== 0, defaultExtension = text("lpstrDefExt");
    const filters = readFilters(memory, memory.pointer(address + at.lpstrFilter), wide), index = memory.u32(address + at.nFilterIndex);
    let directory = files.resolvePath(folderOf(given) || text("lpstrInitialDir") || files.currentDir);
    if (!files.directoryExists(directory)) directory = files.resolvePath(files.currentDir);

    return guest.park(new Promise<number>((resolve, reject) => {
        const dialog = openFileDialog({
            caption: text("lpstrTitle") || (save ? "Save As" : "Open"), save, multiple,
            // Before there were filters, a program asked for files of a kind with a mask in place of a name.
            filters: filters.length === 0 && hasWildcard(initial) ? [{ label: initial, pattern: initial }] : filters,
            index: Math.max(1, Math.min(index, filters.length)), initial: hasWildcard(initial) ? "" : initial,
        }, choice => {
            try {
                const result = choice ? take(choice) : end(0);
                if (result === undefined) return;
                dialog.close();
                resolve(result);
            } catch (error) {
                dialog.close();
                reject(error);
            }
        });
        const say = (state: FileDialogState): undefined => { dialog.show(state); }, refuse = (error: string): undefined => say({ error });
        const list = (): undefined => say({ directory, entries: files.listDirectory(directory).map(({ name, kind }) => ({ name, dir: kind === "dir" })) });
        list();

        /** What the function answers, or undefined when the dialog goes on. */
        function take({ name: typed, index: chosen, replace }: FileDialogChoice): number | undefined {
            const names = namesIn(typed.trim(), multiple), paths: string[] = [];
            for (const name of names) {
                if (!isName(name)) return refuse("Enter a valid file name.");
                let path = files.resolvePath(/^(?:[a-z]:|[\\/])/i.test(name) ? name : `${directory}\\${name}`);
                if (files.directoryExists(path)) {
                    if (names.length > 1) return refuse("Choose files only, or one folder.");
                    directory = path;
                    return list();
                }
                if (defaultExtension !== undefined && !files.fileExists(path)) path = withExtension(path, defaultExtension, filters, filters[chosen - 1]);
                if (flags & (OFN_PATHMUSTEXIST | OFN_FILEMUSTEXIST) && !files.directoryExists(folderOf(path))) return refuse("The folder does not exist.");
                const exists = files.fileExists(path);
                if (!save && flags & OFN_FILEMUSTEXIST && !exists) return refuse("The file does not exist.");
                if (save && flags & OFN_OVERWRITEPROMPT && exists && !replace) return say({ overwrite: path.slice(folderOf(path).length) });
                paths.push(path);
            }
            return paths.length > 0 ? answer(paths, chosen) : refuse("Enter a valid file name.");
        }

        function answer([path, ...more]: string[], chosen: number): number | undefined {
            const folder = folderOf(path!), several = more.length > 0, explorer = (flags & OFN_EXPLORER) !== 0;
            const parts = [folder.length > 3 ? folder.slice(0, -1) : folder, ...[path!, ...more].map(each => each.slice(folder.length))];
            if (several && more.some(each => folderOf(each) !== folder)) return refuse("Choose files of one folder.");
            // Windows gives short names there, which we do not have.
            if (several && !explorer && parts.some(part => part.includes(" "))) return refuse("The program takes only one file when a name has spaces.");
            // Another thread can have released it while this one waited.
            if (!admitted()) return end(CDERR_INITIALIZATION);

            const base = path!.slice(folder.length), dot = several ? -1 : base.lastIndexOf(".");
            const result = several ? parts.join(explorer ? "\0" : " ") : path!, content = multiple && explorer ? `${result}\0` : result;
            const data = memory.data(), kept = flags & ~OFN_EXTENSIONDIFFERENT & ~(flags & OFN_HIDEREADONLY ? OFN_READONLY : 0);
            const different = !several && defaultExtension !== undefined && extensionOf(base) !== defaultExtension.toLowerCase();
            data.setUint32(address + at.Flags, different ? kept | OFN_EXTENSIONDIFFERENT : kept, true);
            if (filters.length > 0) data.setUint32(address + at.nFilterIndex, chosen, true);
            data.setUint16(address + at.nFileOffset, several ? lengthOf(parts[0]!, wide) + 1 : lengthOf(folder, wide), true);
            data.setUint16(address + at.nFileExtension, dot < 0 ? 0 : lengthOf(folder + base.slice(0, dot + 1), wide), true);
            if (titleCapacity > 0 && !several) writeText(memory, title, titleCapacity, base, wide);
            if (!(flags & OFN_NOCHANGEDIR)) files.setCurrentDirectory(folder);

            const required = lengthOf(content, wide) + 1;
            if (buffer !== 0 && required <= capacity) {
                writeText(memory, buffer, capacity, content, wide);
                return end(0, 1);
            }
            if (buffer !== 0 && capacity * unit >= 2) data.setUint16(buffer, required, true);
            return end(FNERR_BUFFERTOOSMALL);
        }
    }));
};

const NO_TITLE = -1, NO_NAME = -10;

/** The name as Windows shows it when it does not hide the extensions of known types. */
const fileTitle = (wide: boolean) => ({ memory }: DialogGuest, path: number, buffer: number, capacity: number): number => {
    const name = path && readText(memory, path, wide);
    if (!name) return NO_NAME;
    const title = name.replace(/\\+$/, "").replace(/^.*\\/, ""), required = lengthOf(title, wide) + 1, room = capacity & 0xffff;
    if (/^[a-z]:\\+$/i.test(name) || title === "") return NO_TITLE;
    if (room < required) return required;
    return writeText(memory, buffer, room, title, wide) ? 0 : NO_TITLE;
};

export const FILE_DIALOG_EXPORTS: SharedExports<DialogGuest> = {
    ...ansiAndWide("GetOpenFileName", "p:u", fileDialog(false)),
    ...ansiAndWide("GetSaveFileName", "p:u", fileDialog(true)),
    ...ansiAndWide("GetFileTitle", "ppu:i", fileTitle),
    CommDlgExtendedError: [":u", ({ dialogErrors, kernel }) => dialogErrors.get(kernel.getCurrentThreadId()) ?? 0],
};
