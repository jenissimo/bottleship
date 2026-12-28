import { System } from "../../core/system";
import type { X86Context } from "../../core/thunking/thunk-dispatcher";
import { exports as heap } from "../../modules/kernel32/memory";
import { windows as windowInfos } from "../../modules/user32/shared-state";
import { Guest32 } from "../guest32";
import type { UserGuest } from "./user-guest";

// The heap functions need no registers.
// @transient(empty, and nobody writes to it)
const NO_REGISTERS = {} as X86Context;

class UserGuest32 extends Guest32 implements UserGuest {
    get windows() { return System.getInstance().windowManager; }

    isWindow(hwnd: number): boolean {
        const window = windowInfos.get(hwnd);
        return window !== undefined && !window.pendingDestroy;
    }

    freeGlobal(handle: number): void {
        const process = System.getInstance().process;
        if (process) heap.GlobalFree!(NO_REGISTERS, process.getCurrentMemory(), [handle]);
    }
}

// @transient(holds the call being answered, and only until it is answered)
export const userGuest32 = new UserGuest32();
