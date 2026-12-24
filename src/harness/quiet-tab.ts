/**
 * A tab that an agent drives (`?bs=<name>`, see session.ts) must not disturb the person at
 * the machine: a game in it would take the real mouse cursor and play through the speakers.
 * The guest gets the same signals from both, only the host side effect is gone.
 */

import { sessionFromLocation } from "./session";

export function isQuietTab(search: string = typeof location === "undefined" ? "" : location.search): boolean {
    return sessionFromLocation(search) !== "";
}

/** Render to nothing. The context keeps its clock and its worklet, and so the guest's play cursor. */
export function silenceContext(context: AudioContext): void {
    const ctx = context as AudioContext & { setSinkId?: (sink: { type: "none" }) => Promise<void> };
    ctx.setSinkId?.({ type: "none" }).catch((e) => console.warn("quiet tab: audio output stays on:", e));
}

/**
 * Pointer Lock without the browser's lock. The page sees the element, the events and the
 * refusal without a user gesture as usual. Relative motion needs nothing: `movementX/Y` are
 * filled in for an unlocked pointer too.
 */
export function virtualizePointerLock(doc: Document, elementPrototype: Element, isActivated: () => boolean): void {
    let locked: Element | null = null;
    // A page may lock again without a gesture after it released the lock itself.
    let releasedByPage = false;
    const announce = (type: "pointerlockchange" | "pointerlockerror") =>
        new Promise<void>((done) => setTimeout(() => {
            doc.dispatchEvent(new Event(type));
            done();
        }, 0));

    Object.defineProperty(doc, "pointerLockElement", { configurable: true, get: () => locked });
    doc.exitPointerLock = () => {
        if (!locked) return;
        locked = null;
        releasedByPage = true;
        void announce("pointerlockchange");
    };
    elementPrototype.requestPointerLock = function (this: Element): Promise<void> {
        if (!locked && !releasedByPage && !isActivated()) {
            return announce("pointerlockerror").then(() => {
                throw new DOMException("A user gesture is required to request Pointer Lock.", "NotAllowedError");
            });
        }
        locked = this;
        return announce("pointerlockchange");
    };
}

export function installQuietTab(): void {
    if (!isQuietTab()) return;
    virtualizePointerLock(document, Element.prototype, () => navigator.userActivation?.isActive ?? true);
}
