export const SHARE_READ = 1, SHARE_WRITE = 2, SHARE_DELETE = 4;

/** What an open file lets its owner do, and what it lets others do at the same time. Both are SHARE_ bits. */
export interface Opening { readonly rights: number; readonly share: number }

/** Which files are open, and which are about to get another name or none. Every path is a resolved one. */
export class FileSharing {
    private readonly open = new Map<string, Set<Opening>>();
    private readonly changing = new Set<string>();

    admits(path: string, { rights, share }: Opening): boolean {
        const key = path.toLowerCase();
        if (this.changing.has(key)) return false;
        for (const other of this.open.get(key) ?? []) {
            if ((rights & ~other.share) || (other.rights & ~share)) return false;
        }
        return true;
    }

    /** Counts the file as open until the returned function is called. */
    enter(path: string, opening: Opening): () => void {
        const key = path.toLowerCase(), open = this.open.get(key) ?? new Set<Opening>();
        this.open.set(key, open.add(opening));
        return () => {
            open.delete(opening);
            if (!open.size) this.open.delete(key);
        };
    }

    /** Keeps everybody away from the files until the returned function is called. Undefined when one of them is in use. */
    claim(...paths: string[]): (() => void) | undefined {
        const keys = paths.map(path => path.toLowerCase());
        if (keys.some(key => this.changing.has(key) || this.open.has(key))) return undefined;
        for (const key of keys) this.changing.add(key);
        return () => { for (const key of keys) this.changing.delete(key); };
    }
}
