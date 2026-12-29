/** What setTimeout can wait for. A longer delay is over at once. */
const LONGEST_DELAY = 0x7fffffff;

/** Runs `action` after any time that a program asks for, and never after Infinity. Returns how to stop the timer. */
export function startTimer(milliseconds: number, action: () => void): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = (left: number): void => {
        const part = Math.min(left, LONGEST_DELAY);
        timer = setTimeout(() => { if (left > part) wait(left - part); else action(); }, part);
    };
    if (milliseconds < Infinity) wait(milliseconds);
    return () => clearTimeout(timer);
}
