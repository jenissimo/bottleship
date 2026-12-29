/**
 * The message boxes that wait for an answer, for reports, the harness and the page. A 32-bit program
 * has a window of its own for each. The page draws those of a 64-bit program.
 */

import { harnessBus } from "../harness/event-bus";

interface OpenMessageBox {
    readonly text: string;
    readonly caption: string;
    readonly uType: number;
    readonly sinceMs: number;
    readonly answer: (result: number) => void;
    readonly remove?: () => void;
}

let nextId = 0;
// @refuse(a message box is open)
const open = new Map<number, OpenMessageBox>();

/** report() has them: a program that waits for an answer looks like a hang otherwise. */
export function pendingMessageBoxes(): Array<{ id: number; text: string; caption: string; uType: number; waitingMs: number }> {
    const now = performance.now();
    return [...open].map(([id, { text, caption, uType, sinceMs }]) => ({ id, text, caption, uType, waitingMs: Math.round(now - sinceMs) }));
}

function announce(type: string, text: string, caption: string, uType: number, answer: (result: number) => void,
    more: object = {}, remove?: () => void): number {
    const id = ++nextId;
    open.set(id, { text, caption, uType, sinceMs: performance.now(), answer, remove });
    self.postMessage({ type, id, text, caption, uType, ...more });
    harnessBus.emit("modalShown", { id, text, caption, uType });
    return id;
}

/** A box that is a window of the program is on the screen. `answer` presses a button of it, `remove` takes the window away. */
export function messageBoxShown(text: string, caption: string, uType: number, answer: (result: number) => void, remove: () => void): number {
    return announce("message_box_shown", text, caption, uType, answer, {}, remove);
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
