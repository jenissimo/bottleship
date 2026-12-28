/** Queue order is FIFO within a priority. The CPU owner supplies live eligibility
 * and priority so suspension, boosts and reassignment need no queue rebuild. */
export class ReadyQueue<T extends object> {
    ids: number[] = [];

    constructor(private readonly runnable: (id: number) => T | undefined,
        private readonly priority: (thread: T) => number) {}

    enqueue(id: number, first = false): boolean {
        if (first) this.remove(id);
        else if (this.ids.includes(id)) return false;
        if (first) this.ids.unshift(id);
        else this.ids.push(id);
        return true;
    }

    remove(id: number): boolean {
        const i = this.ids.indexOf(id);
        if (i < 0) return false;
        if (i + 1 < this.ids.length) this.ids.copyWithin(i, i + 1);
        this.ids.pop();
        return true;
    }

    hasPeer(floor: number, excludeId: number): boolean {
        for (let i = 0; i < this.ids.length; ++i) {
            const id = this.ids[i];
            if (id === excludeId) continue;
            const thread = this.runnable(id);
            if (thread && this.priority(thread) >= floor) return true;
        }
        return false;
    }

    /** When a preferred peer disappeared, fall back to the first eligible thread,
     * including the caller whose context may already have been saved. */
    pick(excludeId?: number, floor = 0, byPriority = true): T | null {
        let first: T | null = null, best: T | null = null;
        let highest = floor - 1;
        for (let i = 0; i < this.ids.length; ++i) {
            const id = this.ids[i];
            const thread = this.runnable(id);
            if (!thread) continue;
            first ??= thread;
            if (id === excludeId) continue;
            const priority = this.priority(thread);
            if (priority < floor || priority <= highest) continue;
            if (!byPriority) return thread;
            highest = priority;
            best = thread;
        }
        return best ?? first;
    }
}
