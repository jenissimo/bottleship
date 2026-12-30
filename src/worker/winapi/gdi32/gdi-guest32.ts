import { Guest32 } from "../guest32";
import { withGdi } from "./canvas-gdi";
import type { GdiGuest } from "./device-context";

// @transient(holds the call being answered, and only until it is answered)
export const gdiGuest32: Guest32 & GdiGuest = withGdi(new Guest32());
