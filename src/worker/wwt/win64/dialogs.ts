import { EmulatorConfig, encodeAnsiString } from "../../core/emulator-config-manager";
import { requestMessageBox } from "../../runtime/dialog-bridge";
import type { Win64Call } from "./abi";
import type { Desktop } from "./desktop";
import type { Win64Machine } from "./machine";
import { WRITE } from "./memory";

const OFN_OVERWRITEPROMPT = 2, OFN_NOCHANGEDIR = 8, OFN_EXTENSIONDIFFERENT = 0x400;
const OFN_PATHMUSTEXIST = 0x800, OFN_FILEMUSTEXIST = 0x1000;
const FNERR_INVALIDFILENAME = 0x3002, FNERR_BUFFERTOOSMALL = 0x3003;
const CDERR_STRUCTSIZE = 1, CDERR_INITIALIZATION = 2;
type ReadText = (ptr: bigint, wide: boolean) => string;

export function installWindowDialogs(machine: Win64Machine, desktop: Desktop, text: ReadText) {
    const { imports, memory } = machine;
    const errors = new Map<bigint, number>();
    const pending = new Set<() => void>();
    const messageBoxes: { text: string; caption: string }[] = [];
    imports.define("comdlg32.dll", "CommDlgExtendedError", c => errors.get(c.teb) ?? 0);

    function fileDialog(c: Win64Call, wide: boolean, save: boolean) {
        const fs = desktop.fileSystem, teb = c.teb, ofn = c.arg(0);
        const fail = (err: number) => { errors.set(teb, err); return 0; };
        errors.delete(teb);
        if (!fs || typeof MessageChannel === "undefined") return fail(CDERR_INITIALIZATION);
        if (!memory.valid(ofn, 136, WRITE)) return fail(CDERR_STRUCTSIZE);
        const size = memory.u32(ofn);
        if ((size !== 136 && size !== 152) || !memory.valid(ofn, size, WRITE)) return fail(CDERR_STRUCTSIZE);
        const file = memory.u64(ofn + 48n), capacity = memory.u32(ofn + 56n), stride = wide ? 2 : 1;
        const title = memory.u64(ofn + 64n), titleCapacity = memory.u32(ofn + 72n);
        const flags = memory.u32(ofn + 96n);
        // Template or hook dialogs require a real guest dialog procedure.
        if (flags & (0x20 | 0x40 | 0x80 | 0x200)) return fail(CDERR_INITIALIZATION);
        if (!capacity || !memory.valid(file, capacity * stride, WRITE) ||
            (title && titleCapacity && !memory.valid(title, titleCapacity * stride, WRITE))) return fail(FNERR_INVALIDFILENAME);

        const codePage = EmulatorConfig.getInstance().ansiCodePage;
        const length = (value: string) => wide ? value.length : encodeAnsiString(value, codePage).length;
        function store(ptr: bigint, value: string) {
            if (wide) {
                const dest = memory.view(ptr, (value.length + 1) * 2, WRITE);
                for (let i = 0; i < value.length; ++i) dest.setUint16(i * 2, value.charCodeAt(i), true);
                dest.setUint16(value.length * 2, 0, true);
            } else {
                const bytes = encodeAnsiString(value, codePage);
                const dest = memory.bytes(ptr, bytes.length + 1, WRITE);
                dest.set(bytes); dest[bytes.length] = 0;
            }
        }
        const initial = text(file, wide);
        let directory = fs.resolvePath(text(memory.u64(ofn + 80n), wide) || fs.currentDir);
        if (initial.includes("\\")) directory = fs.resolvePath(initial.slice(0, initial.lastIndexOf("\\") + 1));
        if (!fs.directoryExists(directory)) directory = fs.resolvePath(fs.currentDir);
        const caption = text(memory.u64(ofn + 88n), wide) || (save ? "Save As" : "Open");
        const extension = text(memory.u64(ofn + 104n), wide);
        const filters: { label: string; pattern: string }[] = [];
        let filter = memory.u64(ofn + 24n);
        while (filter && filters.length < 256) {
            const label = text(filter, wide);
            if (!label) break;
            filter += BigInt((length(label) + 1) * stride);
            const pattern = text(filter, wide);
            if (!pattern) break;
            filters.push({ label, pattern });
            filter += BigInt((length(pattern) + 1) * stride);
        }
        const index = memory.u32(ofn + 44n);
        const { port1: port, port2 } = new MessageChannel();
        machine.suspendAsync(new Promise<number>(resolve => {
            function finish(result: number) {
                if (!pending.delete(cancel)) return;
                port.onmessage = null;
                port.postMessage({ close: true });
                port.close();
                resolve(result);
            }
            function cancel() { finish(0); }
            pending.add(cancel);
            function list() {
                const entries = fs!.listDirectory(directory).map(({ name, kind }) => ({ name, dir: kind === "dir" }));
                port.postMessage({ directory, entries });
            }
            let overwrite: string | undefined;
            function choose(name: string, filterIndex: number, replace: boolean) {
                if (!fs) return finish(fail(CDERR_INITIALIZATION));
                const invalid = (reason: string) => port.postMessage({ error: reason });
                if (!name || /[<>|"?*\x00-\x1f]/.test(name) || /:/.test(name.slice(2)) || name.startsWith("\\\\")) {
                    return invalid("Enter a valid file name.");
                }
                let path = fs.resolvePath(/^(?:[a-z]:|[\\/])/i.test(name) ? name : directory + "\\" + name);
                if (fs.directoryExists(path)) { directory = path; return list(); }
                if (extension && !path.slice(path.lastIndexOf("\\") + 1).includes(".") && !name.endsWith(".")) {
                    const withExtension = path + "." + extension;
                    if (save || fs.fileExists(withExtension)) path = withExtension;
                }
                const offset = path.lastIndexOf("\\") + 1, folder = path.slice(0, offset);
                const base = path.slice(offset), dot = base.lastIndexOf(".");
                if ((flags & (OFN_PATHMUSTEXIST | OFN_FILEMUSTEXIST)) && !fs.directoryExists(folder)) {
                    return invalid("The folder does not exist.");
                }
                const exists = fs.fileExists(path);
                if (!save && (flags & OFN_FILEMUSTEXIST) && !exists) return invalid("The file does not exist.");
                if (save && (flags & OFN_OVERWRITEPROMPT) && exists && (!replace || overwrite !== path)) {
                    overwrite = path;
                    return port.postMessage({ overwrite: base });
                }
                // Another guest thread can release the caller's buffers while this thread waits.
                if (!memory.valid(ofn, size, WRITE) || !memory.valid(file, capacity * stride, WRITE) ||
                    (title && titleCapacity && !memory.valid(title, titleCapacity * stride, WRITE))) {
                    return finish(fail(CDERR_INITIALIZATION));
                }
                const required = length(path) + 1;
                if (required > capacity) {
                    if (capacity * stride >= 2) memory.view(file, 2, WRITE).setUint16(0, required, true);
                    return finish(fail(FNERR_BUFFERTOOSMALL));
                }
                store(file, path);
                if (title && titleCapacity) store(title, length(base) < titleCapacity ? base : "");
                const outputs = memory.view(ofn, size, WRITE);
                outputs.setUint32(44, filterIndex >= 1 && filterIndex <= filters.length ? filterIndex : 1, true);
                outputs.setUint16(100, length(folder), true);
                outputs.setUint16(102, dot < 0 ? 0 : length(folder + base.slice(0, dot + 1)), true);
                if (extension) {
                    const different = dot < 0 || base.slice(dot + 1).toLowerCase() !== extension.toLowerCase();
                    outputs.setUint32(96, different ? flags | OFN_EXTENSIONDIFFERENT : flags & ~OFN_EXTENSIONDIFFERENT, true);
                }
                if (!(flags & OFN_NOCHANGEDIR)) fs.setCurrentDirectory(folder);
                finish(1);
            }
            port.onmessage = event => {
                const answer = event.data;
                if (!answer || typeof answer.name !== "string") return cancel();
                try { choose(answer.name.trim(), answer.index, !!answer.replace); }
                catch { finish(fail(CDERR_INITIALIZATION)); }
            };
            const host = self as unknown as Worker;
            host.postMessage({ type: "win64_file_dialog", port: port2, save, caption, filters,
                index, initial: initial.slice(initial.lastIndexOf("\\") + 1) }, [port2]);
            list();
        }));
    }

    for (const suffix of ["A", "W"]) {
        const wide = suffix === "W";
        imports.define("comdlg32.dll", "GetOpenFileName" + suffix, c => fileDialog(c, wide, false));
        imports.define("comdlg32.dll", "GetSaveFileName" + suffix, c => fileDialog(c, wide, true));
        imports.define("user32.dll", "MessageBox" + suffix, c => {
            const message = text(c.arg(1), wide), caption = c.arg(2) ? text(c.arg(2), wide) : "Error";
            if (messageBoxes.length === 8) messageBoxes.shift();
            messageBoxes.push({ text: message, caption });
            machine.suspendAsync(requestMessageBox(message, caption, c.u32(3), true));
        });
        imports.define("shell32.dll", "ShellExecute" + suffix, c => {
            const verb = text(c.arg(1), wide).toLowerCase(), file = text(c.arg(2), wide);
            const args = text(c.arg(3), wide), directory = text(c.arg(4), wide);
            if (verb && verb !== "open") return 31;
            if (!file) return 2;
            if (/^(?:[a-z][\w+.-]+:|[\\/]{2})/i.test(file)) return 5;
            if (desktop.isSelfImage?.(file, directory)) return desktop.requestReExec?.(args) ? 33 : 5;
            const fs = desktop.fileSystem;
            if (!fs) return 5;
            const path = fs.resolvePath(directory && !/^[a-z]:/i.test(file) ? directory + "\\" + file : file);
            return fs.fileExists(path) || fs.directoryExists(path) ? 31 : 2;
        });
    }
    return { messageBoxes, dispose() { for (const cancel of pending) cancel(); } };
}
