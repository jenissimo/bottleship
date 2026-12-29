import { decodeAnsi } from "../../core/memory/ansi-text";
import { LogCategory, Logger, LogLevel } from "../../core/logger";

const LONGEST = 32768;

/**
 * What the program writes into a log of its own goes into ours too: error files always, others in detail only.
 *
 * It asks `isConsoleEnabled`, because `isEnabled` is true whenever a log stream is attached, as it is
 * during a measurement. A program that logs all the time would then pay for the decoding just there.
 */
export function mirrorGuestLog(path: string, bytes: Uint8Array): void {
    if (!bytes.length || bytes.length >= LONGEST) return;
    const name = path.toLowerCase(), error = name.endsWith(".err") || name.includes("blizzarderror");
    if (!error && !name.endsWith(".log") && !name.endsWith(".txt")) return;
    const level = error ? LogLevel.NORMAL : LogLevel.VERBOSE;
    if (!Logger.isConsoleEnabled(LogCategory.KERNEL32, level)) return;
    const message = `"${path}": "${decodeAnsi(bytes).trimEnd()}"`;
    if (error) Logger.log(LogCategory.KERNEL32, message);
    else Logger.verbose(LogCategory.KERNEL32, message);
}
