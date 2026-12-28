import type { InputManager } from "../../runtime/input/input-manager";
import type { WindowManager } from "../../runtime/windowing/window-manager";
import type { Guest } from "../guest";

/** What USER32 behaviour asks of the calling program besides what every function gets. */
export interface UserGuest extends Guest {
    readonly windows: WindowManager;
    readonly input: InputManager;
    /** GlobalFree of the program's own heap. */
    freeGlobal(handle: number): void;
}
