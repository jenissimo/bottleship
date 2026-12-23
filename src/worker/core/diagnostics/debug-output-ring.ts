/**
 * The last lines the guest wrote through OutputDebugString.
 *
 * A self-checking program states its verdict there and then returns from main, so the line
 * that explains an exit is written moments before the process is gone. The log ring holds
 * it only until the next burst of output; this keeps the tail the exit outcome reports.
 * Text arrives in arbitrary chunks (a line may span calls, one call may hold several), so
 * lines are assembled here rather than stored per call.
 */

const MAX_LINES = 64;
const MAX_PARTIAL = 4096;

class DebugOutputRing {
    private lines: string[] = [];
    private partial = "";

    push(text: string): void {
        const parts = (this.partial + text).split(/\r?\n/);
        this.partial = (parts.pop() ?? "").slice(-MAX_PARTIAL);
        for (const line of parts) {
            this.lines.push(line);
            if (this.lines.length > MAX_LINES) this.lines.shift();
        }
    }

    /** Up to `count` most recent lines, oldest first; an unterminated tail counts as a line. */
    recent(count = 16): string[] {
        const all = this.partial ? [...this.lines, this.partial] : this.lines;
        return all.slice(Math.max(0, all.length - count));
    }

    /** The newest line with visible text, or null. */
    lastLine(): string | null {
        const all = this.recent(MAX_LINES + 1);
        for (let i = all.length - 1; i >= 0; i--) if (all[i]!.trim()) return all[i]!;
        return null;
    }

    clear(): void {
        this.lines = [];
        this.partial = "";
    }
}

export const debugOutputRing = new DebugOutputRing();
