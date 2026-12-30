/**
 * The message boxes and file dialogs that wait for an answer, for reports, the harness and the page. A
 * 32-bit program has a window of its own for a message box. The page draws those of a 64-bit program, and
 * the file dialogs of both.
 */

import { harnessBus } from "../harness/event-bus";

interface OpenMessageBox {
    readonly text: string;
    readonly caption: string;
    readonly uType: number;
    readonly sinceMs: number;
    readonly answer: (result: number) => void;
    readonly choose?: (choice: FileDialogChoice | null) => void;
    readonly remove?: () => void;
}

export interface FileDialogView {
    readonly caption: string;
    readonly save: boolean;
    /** The name may be several ones, each in quotes. */
    readonly multiple: boolean;
    readonly filters: readonly { label: string; pattern: string }[];
    /** Of the filter that is on, from 1. */
    readonly index: number;
    readonly initial: string;
}

/** What the page shows next: another directory, what is wrong with the choice, or the file that it would replace. */
export interface FileDialogState {
    readonly directory?: string;
    readonly entries?: readonly { name: string; dir: boolean }[];
    readonly error?: string;
    readonly overwrite?: string;
}

export interface FileDialogChoice {
    readonly name: string;
    readonly index: number;
    /** The user has agreed to lose the file of that name. */
    readonly replace: boolean;
}

let nextId = 0;
// @refuse(a message box or a file dialog is open)
const open = new Map<number, OpenMessageBox>();

/** report() has them: a program that waits for an answer looks like a hang otherwise. */
export function pendingMessageBoxes(): Array<{ id: number; text: string; caption: string; uType: number; waitingMs: number; fileDialog: boolean }> {
    const now = performance.now();
    return [...open].map(([id, { text, caption, uType, sinceMs, choose }]) =>
        ({ id, text, caption, uType, waitingMs: Math.round(now - sinceMs), fileDialog: !!choose }));
}

function announce(type: string, text: string, caption: string, uType: number, answer: (result: number) => void,
    more: object = {}, { remove, choose }: Pick<OpenMessageBox, "remove" | "choose"> = {}): number {
    const id = ++nextId;
    open.set(id, { text, caption, uType, sinceMs: performance.now(), answer, remove, choose });
    self.postMessage({ type, id, text, caption, uType, ...more });
    harnessBus.emit("modalShown", { id, text, caption, uType, fileDialog: !!choose });
    return id;
}

/** A box that is a window of the program is on the screen. `answer` presses a button of it, `remove` takes the window away. */
export function messageBoxShown(text: string, caption: string, uType: number, answer: (result: number) => void, remove: () => void): number {
    return announce("message_box_shown", text, caption, uType, answer, {}, { remove });
}

export function messageBoxClosed(id: number): void {
    if (open.delete(id)) self.postMessage({ type: "message_box_closed", id });
}

/** The program is over, and nobody waits for an answer any more. */
export function resetMessageBoxes(): void {
    for (const [id, { remove }] of [...open]) {
        remove?.();
        messageBoxClosed(id);
    }
}

/** Lets the page draw the box. */
export function requestMessageBox(text: string, caption: string, uType: number, interactive = false): Promise<number> {
    return new Promise(resolve => {
        const id = announce("show_message_box", text, caption, uType, result => {
            open.delete(id);
            resolve(result);
        }, interactive ? { interactive } : {});
    });
}

export function resolveMessageBox(id: number, result: number): void {
    open.get(id)?.answer(result);
}

/** Lets the page draw a file dialog. `choose` gets every choice of the user, null for Cancel, until `close`. */
export function openFileDialog(view: FileDialogView, choose: (choice: FileDialogChoice | null) => void) {
    const text = view.save ? "The program asks for a file to save" : "The program asks for a file to open";
    const id = announce("show_file_dialog", text, view.caption, 0, () => choose(null), view, { choose });
    return {
        show(state: FileDialogState): void { self.postMessage({ type: "file_dialog_state", id, state }); },
        close(): void { messageBoxClosed(id); },
    };
}

export function answerFileDialog(id: number, choice: FileDialogChoice | null): void {
    open.get(id)?.choose?.(choice);
}
