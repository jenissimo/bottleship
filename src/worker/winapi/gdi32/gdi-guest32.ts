import { Guest32 } from "../guest32";
import { CANVAS_GDI } from "./canvas-gdi";
import type { GdiGuest } from "./device-context";

// @transient(holds the call being answered, and only until it is answered)
export const gdiGuest32: Guest32 & GdiGuest = Object.assign(new Guest32(), CANVAS_GDI);
