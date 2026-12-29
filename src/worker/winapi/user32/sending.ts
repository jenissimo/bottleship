/**
 * USER32 behaviour that sends messages. The window procedure is code of the program, so such a
 * function stops where Windows waits for it: it yields the message and gets the LRESULT back. How the
 * procedure is called is the business of modules/user32/window-guest.ts and wwt/win64/desktop.ts.
 *
 * Anything can have changed when the answer comes: windows are gone, others are active.
 */
import type { UpperHalves } from "../../runtime/windowing/message-queue";
import type { UserGuest } from "./user-guest";

/** How long the sender waits for a thread that does not answer. */
export interface Patience {
    /** Infinity for no limit. */
    readonly milliseconds: number;
    /** The sender does not run what others send to it in the meantime. */
    readonly deaf: boolean;
    /** Why there is no answer. */
    failure?: "timeout" | "gone";
}

export interface Sent {
    readonly hwnd: number;
    readonly message: number;
    readonly wParam: number;
    readonly lParam: number;
    /** Given when a program sends the message: then wParam and lParam are the lower halves only. */
    readonly upper?: UpperHalves;
    /** A window of another thread gets it posted, and nobody waits. */
    readonly notify?: boolean;
    /** Whether the text that lParam points to is UTF-16. */
    readonly wide?: boolean;
    readonly patience?: Patience;
}

/** Any other function. It runs on the calling thread, and may be one of ours that waits. */
export interface Called {
    readonly address: number;
    readonly args: readonly (number | bigint)[];
}

/**
 * A yield gives the lower 32 bits of the LRESULT and leaves the upper ones in guest.upper. It gives 0
 * for a window without a procedure of the program.
 */
export type Sending<Result = number> = Generator<Sent | Called, Result, number>;

/** As SharedExport. A call that sends nothing answers at once and needs no generator. */
export type SendingExport<G extends UserGuest = UserGuest> = readonly [signature: string, run: (guest: G, ...args: number[]) => number | Sending];
export type SendingExports<G extends UserGuest = UserGuest> = Readonly<Record<string, SendingExport<G>>>;

/** Lets `conversation` run and gives another answer. */
export function* answering(conversation: number | Sending, answer: number): Sending {
    if (typeof conversation !== "number") yield* conversation;
    return answer;
}
