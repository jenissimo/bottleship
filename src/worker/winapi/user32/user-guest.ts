import type { InputManager } from "../../runtime/input/input-manager";
import type { WindowInfo } from "../../modules/user32/shared-state";
import type { WindowManager } from "../../runtime/windowing/window-manager";
import type { Guest } from "../guest";
import type { Called } from "./sending";

/** What USER32 behaviour asks of the calling program besides what every function gets. */
export interface UserGuest extends Guest {
    readonly windows: WindowManager;
    readonly input: InputManager;
    /** The module of the program itself. */
    mainModule(): number;
    /** GlobalFree of the program's own heap. */
    freeGlobal(handle: number): void;
}

export interface WindowChange { moved: boolean; resized: boolean; shown: boolean; hidden: boolean; redraw: boolean }

/** Who draws the windows of the program. */
export interface WindowScreen {
    /** The window is about to give up its pixels. `moves`: to appear in another place. */
    uncover(window: WindowInfo, moves: boolean): void;
    /** The window has its new place, and the program does not know yet. */
    placed(window: WindowInfo, change: WindowChange): void;
    /** The program has heard of the change. The update region is owed a WM_PAINT. */
    paint(window: WindowInfo, appears: boolean): void;
    /** DefWindowProc keeps a new text for the window. */
    rename(window: WindowInfo, text: string): void;
    /** What the host shows of the desktop may have changed. */
    refresh(): void;
}

/** For functions that move, show, hide and destroy windows. */
export interface WindowGuest extends UserGuest {
    readonly screen: WindowScreen;
    /** Whether a procedure of the program gets the messages of the window. */
    receives(hwnd: number): boolean;
    /** The procedure of the window as a caller of the A or the W function sees it. It can be one of ours. */
    procedureOf(window: WindowInfo, wide: boolean): number;
    /** Gives the window another procedure, or back what `procedureOf` has told. */
    subclass(window: WindowInfo, procedure: number): void;
    /** Memory that the program can read, or 0. */
    allocate(size: number): number;
    release(address: number): void;
    /** PostMessage of what a window hears only because its thread is another one. */
    post(hwnd: number, message: number, wParam: number, lParam: number): void;
    /** The window is about to go: what works for it by itself stops, such as timers. */
    retire(window: WindowInfo): void;
    /** Takes the window out of every table. */
    forget(hwnd: number): void;
    /** WaitForSingleObject for a conversation: the thread can wait in the middle of one. */
    pause(event: number, timeoutMs: number): Called;
    /** `thread` has been sent a message: if it waits inside a function that takes messages, it goes on. */
    interrupt(thread: number): void;
}
