/**
 * Is the guest idle ON PURPOSE — a UI thread parked on its message queue in front of a
 * visible window that has something to press, or in a file dialog that the page draws?
 *
 * A launcher / setup dialog presents nothing while it waits, so a run gated on present
 * serials reads it as a hang at whatever serial the last full-screen flip left behind.
 * The thread list cannot tell the two apart either: a thread blocked in GetMessage is
 * WAITING exactly like a deadlocked one. This verdict can, because only it joins the
 * queue waiters to the window tree. Pure (no globals) so every refusal has a test.
 */

const WS_CHILD = 0x40000000;
const WS_DISABLED = 0x08000000;
const BS_TYPEMASK = 0xf;
const BS_GROUPBOX = 0x7;

/** Classes a click can actually do something with. A Static whose text merely
 *  MENTIONS a button ("To Play … click on New Game") is not the button. */
const CLICKABLE_CLASSES = new Set(["button", "combobox", "listbox", "edit",
    "msctls_trackbar32", "scrollbar"]);

export function isClickable(w: { systemControlClass?: string }): boolean {
    return CLICKABLE_CLASSES.has((w.systemControlClass ?? "").trim().toLowerCase());
}

export interface AwaitingInputWindow {
    title: string;
    style: number;
    visible: boolean;
    children: number[];
    systemControlClass?: string;
}

export interface AwaitingInputThread {
    id: number;
    stateName: string;
    waitReasonName: string | null;
}

export interface AwaitingInputVerdict {
    /** Threads blocked on their message queue (GetMessage, WaitMessage, MsgWait*, a modal dialog). */
    messageWaiters: number[];
    /** Threads that are neither parked on the queue nor blocked — they may still be
     *  working (a loader thread), so the dialog is not necessarily the whole story. */
    runnable: number[];
    windows: Array<{ hwnd: string; title: string; controls: string[] }>;
    /** Captions of the open file dialogs. They are no windows of the guest, and hold their thread like any async call. */
    fileDialogs: readonly string[];
    note: string;
}

const MAX_CONTROLS = 16;

function interactive(w: AwaitingInputWindow): boolean {
    return w.visible && (w.style & WS_DISABLED) === 0;
}

/** A group box is a Button by class and a frame by behaviour: nothing to press. */
function isPressable(w: AwaitingInputWindow): boolean {
    if (!isClickable(w)) return false;
    const button = (w.systemControlClass ?? "").trim().toLowerCase() === "button";
    return !(button && (w.style & BS_TYPEMASK) === BS_GROUPBOX);
}

/** Only a button's caption carries mnemonics; a combo or edit shows its text verbatim. */
function labelOf(w: AwaitingInputWindow): string {
    const button = (w.systemControlClass ?? "").trim().toLowerCase() === "button";
    const text = (button ? w.title.replace(/&(.)/g, "$1") : w.title).trim();
    return text || `(${w.systemControlClass})`;
}

function collectControls(
    wins: ReadonlyMap<number, AwaitingInputWindow>, hwnd: number, out: string[], seen: Set<number>,
): void {
    const w = wins.get(hwnd);
    if (!w || seen.has(hwnd) || !interactive(w)) return;
    seen.add(hwnd);
    if (isPressable(w) && out.length < MAX_CONTROLS) out.push(labelOf(w));
    for (const c of w.children) collectControls(wins, c, out, seen);
}

const WINDOW_NOTE = "a UI thread is blocked on its message queue in front of a window with enabled controls: "
    + "the guest is waiting for input, not hung. Drive it (click/key/waitForControl) rather than "
    + "waiting on present serials; a dialog presents nothing while it waits.";
const FILE_NOTE = "a thread waits for the answer to a file dialog: chooseFile(name) gives it a file, dismissModal() cancels it.";

/**
 * null unless a file dialog is open, or some thread is parked on its message queue AND a
 * visible, enabled top-level window offers at least one visible, enabled control — the two
 * facts that together mean "waiting for the user", whatever else the process is doing.
 */
export function assessAwaitingInput(
    threads: readonly AwaitingInputThread[],
    queueWaiters: readonly number[],
    wins: ReadonlyMap<number, AwaitingInputWindow>,
    fileDialogs: readonly string[] = [],
): AwaitingInputVerdict | null {
    const known = new Set(threads.map((t) => t.id));
    const waiters = new Set<number>();
    for (const id of queueWaiters) if (known.has(id)) waiters.add(id);
    for (const t of threads) if (t.waitReasonName === "MESSAGE") waiters.add(t.id);
    if (waiters.size === 0 && fileDialogs.length === 0) return null;

    const windows: AwaitingInputVerdict["windows"] = [];
    for (const [hwnd, w] of waiters.size > 0 ? wins : []) {
        if ((w.style & WS_CHILD) !== 0 || !interactive(w)) continue;
        const controls: string[] = [];
        const seen = new Set<number>([hwnd]);
        for (const c of w.children) collectControls(wins, c, controls, seen);
        if (controls.length > 0) windows.push({ hwnd: "0x" + hwnd.toString(16), title: w.title, controls });
    }
    if (windows.length === 0 && fileDialogs.length === 0) return null;

    const runnable = threads
        .filter((t) => !waiters.has(t.id) && (t.stateName === "READY" || t.stateName === "RUNNING"))
        .map((t) => t.id);
    return {
        messageWaiters: [...waiters].sort((a, b) => a - b),
        runnable,
        windows,
        fileDialogs,
        note: [...windows.length > 0 ? [WINDOW_NOTE] : [], ...fileDialogs.length > 0 ? [FILE_NOTE] : []].join(" "),
    };
}
