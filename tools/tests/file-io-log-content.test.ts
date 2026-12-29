/**
 * The guest-log CONTENT mirror must be gated on a level that a log STREAM cannot turn on.
 *
 * `Logger.isEnabled(cat, VERBOSE)` answers true whenever a stream callback is attached (for
 * any category the operator has not explicitly quieted), and the harness attaches one for the
 * whole session — so gating the 32 KB codepage decode on it left the work running in
 * exactly the windows where the frame tail is measured.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Logger, LogCategory, LogLevel } from "../../src/worker/core/logger";
import { mirrorGuestLog } from "../../src/worker/winapi/kernel32/guest-logs";

/** The text is decoded for a message and for nothing else. */
let messages: string[], restore: () => void;
const mirror = (path: string, text: string) => mirrorGuestLog(path, new TextEncoder().encode(text));

beforeEach(() => {
    messages = [];
    const spies = [spyOn(Logger, "log"), spyOn(Logger, "verbose")];
    for (const spy of spies) spy.mockImplementation((_category: LogCategory, message: string) => { messages.push(message); });
    restore = () => { for (const spy of spies) spy.mockRestore(); };
});

afterEach(() => {
    restore();
    Logger.setStreamCallback(null);
    Logger.resetCategoryLevels();
});

describe("WriteFile log-content decode gate", () => {
    test("a stream at NORMAL does not decode a routine .txt append", () => {
        Logger.setStreamCallback(() => { /* the harness's session-wide stream */ });
        Logger.setCategoryLevel(LogCategory.KERNEL32, LogLevel.NORMAL);
        // Falsifiability control: the session-wide stream is attached, which is the whole
        // input the OLD gate keyed on — an unconfigured category still reports verbose-enabled
        // because of it, so this test is not passing merely because no stream was present.
        // (KERNEL32 itself no longer answers true: an explicit category level now outranks the
        // stream for every sink — see logger-verbose-stream-gate.test.ts.)
        expect(Logger.isEnabled(LogCategory.SYSTEM, LogLevel.VERBOSE)).toBe(true);

        mirror("C:\\game\\Log.txt", "frame 1234 ok");
        expect(messages).toEqual([]);
    });

    test("an error file is still decoded at NORMAL", () => {
        Logger.setStreamCallback(() => { /* same session-wide stream */ });
        Logger.setCategoryLevel(LogCategory.KERNEL32, LogLevel.NORMAL);
        mirror("C:\\game\\crash.err", "access violation\r\n");
        expect(messages).toEqual(['"C:\\game\\crash.err": "access violation"']);
    });

    test("VERBOSE on the category re-enables the routine mirror", () => {
        Logger.setCategoryLevel(LogCategory.KERNEL32, LogLevel.VERBOSE);
        mirror("C:\\game\\Log.txt", "hello");
        expect(messages).toEqual(['"C:\\game\\Log.txt": "hello"']);
    });

    test("a non-log extension and an oversized write are never decoded", () => {
        Logger.setCategoryLevel(LogCategory.KERNEL32, LogLevel.VERBOSE);
        mirror("C:\\game\\save.dat", "binary");
        mirror("C:\\game\\Log.txt", "x".repeat(32768));
        expect(messages).toEqual([]);
    });
});
