import { requestMessageBox, resetMessageBoxes } from "../../runtime/dialog-bridge";
import { FILE_DIALOG_EXPORTS, type DialogGuest } from "../../winapi/comdlg32/file-dialog";
import type { HandleGuest } from "../../winapi/kernel32/handles";
import type { Desktop } from "./desktop";
import type { Win64Machine } from "./machine";
import { defineShared } from "./shared";

type ReadText = (ptr: bigint, wide: boolean) => string;

export function installWindowDialogs(machine: Win64Machine, desktop: Desktop, program: HandleGuest, text: ReadText) {
    const { imports } = machine;
    const messageBoxes: { text: string; caption: string }[] = [];
    const guest: DialogGuest = { ...program, dialogErrors: new Map(), get files() { return desktop.fileSystem!; } };
    defineShared(imports, "comdlg32.dll", guest, FILE_DIALOG_EXPORTS);

    for (const suffix of ["A", "W"]) {
        const wide = suffix === "W";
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
    return { messageBoxes, dispose: resetMessageBoxes };
}
