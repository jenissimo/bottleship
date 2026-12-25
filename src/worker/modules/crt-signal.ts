/**
 * signal, raise and abort, and the pure virtual call, which ends the process the same way.
 *
 * Handlers run only from raise() and abort(): a hardware fault goes to the program's exception
 * handlers, and there is no console to send SIGINT or SIGBREAK.
 */
import type { ThunkImplementation, ThunkResult } from "../core/thunking/thunk-dispatcher";
import type { Process } from "../core/process";
import { invokeGuestVoidChain } from "./crt-callback-chain";

export interface CrtSignalHost {
    process: Process;
    setErrno(code: number): void;
    terminateProcess(code: number, reason: string): ThunkResult;
    /** Ends the process from the last step of a callback chain, where nothing returns to the caller. */
    endProcessAfterChain(code: number): null;
}

export interface CrtSignalStatics {
    /** [signal, handler] for each signal that does not have its default action. */
    handlers: Array<[number, number]>;
    purecallHandler: number;
}

// @transient(constant)
export const NO_SIGNALS: CrtSignalStatics = { handlers: [], purecallHandler: 0 };

export interface CrtSignalState {
    capture(): CrtSignalStatics;
    restore(s: CrtSignalStatics): void;
}

const EINVAL = 22;
const SIG_DFL = 0;
const SIG_IGN = 1;
const SIG_GET = 2;
const SIG_SGE = 3;
const SIG_ACK = 4;
const SIG_ERR = 0xffffffff;
const SIGFPE = 8;
const SIGABRT = 22;
const SIGABRT_COMPAT = 6;
/** SIGINT, SIGILL, SIGFPE, SIGSEGV, SIGTERM, SIGBREAK, SIGABRT. */
// @transient(constant)
const SIGNALS: ReadonlySet<number> = new Set([2, 4, SIGFPE, 11, 15, 21, SIGABRT]);
/** The floating-point error code a SIGFPE handler gets as its second argument from raise(). */
const FPE_EXPLICITGEN = 0x8c;
const ABORT_EXIT_CODE = 3;

export function registerCrtSignalExports(exports: Record<string, ThunkImplementation>, host: CrtSignalHost): CrtSignalState {
    const handlers = new Map<number, number>();
    let purecallHandler = 0;

    const signalOf = (value: number): number | null => {
        const sig = value === SIGABRT_COMPAT ? SIGABRT : value;
        return SIGNALS.has(sig) ? sig : null;
    };

    /** Calls the handler the program installed. Null when the signal has its default action or is ignored. */
    const callHandler = (sig: number, argument: number, afterwards?: () => null): ThunkResult | null => {
        const handler = handlers.get(sig) ?? SIG_DFL;
        if (handler === SIG_DFL || handler === SIG_IGN) return null;
        // One delivery per signal() call: a handler that wants the next one installs itself again.
        handlers.delete(sig);
        const args = sig === SIGFPE ? [argument, FPE_EXPLICITGEN] : [argument];
        return invokeGuestVoidChain(host.process, [handler], "raise", 0, afterwards, args);
    };

    exports["signal"] = (_ctx, _mem, args) => {
        const sig = signalOf((args[0] ?? 0) | 0), action = (args[1] ?? 0) >>> 0;
        if (sig === null || action === SIG_SGE || action === SIG_ACK) {
            host.setErrno(EINVAL);
            return SIG_ERR;
        }
        const previous = handlers.get(sig) ?? SIG_DFL;
        if (action === SIG_DFL) handlers.delete(sig);
        else if (action !== SIG_GET) handlers.set(sig, action);
        return previous;
    };

    exports["raise"] = (_ctx, _mem, args) => {
        const argument = (args[0] ?? 0) | 0, sig = signalOf(argument);
        if (sig === null) {
            host.setErrno(EINVAL);
            return -1;
        }
        if (handlers.get(sig) === SIG_IGN) return 0;
        return callHandler(sig, argument) ?? host.terminateProcess(ABORT_EXIT_CODE, `msvcrt: raise(${argument})`);
    };

    exports["abort"] = () => callHandler(SIGABRT, SIGABRT, () => host.endProcessAfterChain(ABORT_EXIT_CODE))
        ?? host.terminateProcess(ABORT_EXIT_CODE, "msvcrt: abort() called");

    exports["_purecall"] = () => purecallHandler
        ? invokeGuestVoidChain(host.process, [purecallHandler], "_purecall", 0, () => host.endProcessAfterChain(ABORT_EXIT_CODE))
        : host.terminateProcess(ABORT_EXIT_CODE, "msvcrt: pure virtual function call");

    exports["_set_purecall_handler"] = (_ctx, _mem, args) => {
        const previous = purecallHandler;
        purecallHandler = (args[0] ?? 0) >>> 0;
        return previous;
    };
    exports["_get_purecall_handler"] = () => purecallHandler;

    return {
        capture: () => ({ handlers: [...handlers], purecallHandler }),
        restore: (s) => {
            handlers.clear();
            for (const [sig, handler] of s.handlers) handlers.set(sig, handler);
            purecallHandler = s.purecallHandler;
        },
    };
}