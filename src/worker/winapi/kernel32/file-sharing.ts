import { ACCESS_DENIED, SHARING_VIOLATION } from "./file-guest";

export const SHARE_READ = 1, SHARE_WRITE = 2, SHARE_DELETE = 4;
export const SHARE_ALL = SHARE_READ | SHARE_WRITE | SHARE_DELETE;

/** What an open file lets its owner do, and what it lets others do at the same time. Both are SHARE_ bits. */
export interface Opening {
    readonly rights: number;
    readonly share: number;
    /** FILE_FLAG_DELETE_ON_CLOSE. */
    readonly deletes?: boolean;
}

/** `doomed`: the file goes with its last opening, and nobody can open it any more. */
interface SharedFile { readonly path: string; readonly openings: Set<Opening>; doomed: boolean }

/** Which files are open, and which are about to get another name or none. Every path is a resolved one. */
export class FileSharing {
    private readonly open = new Map<string, SharedFile>();
    private readonly changing = new Set<string>();

    /** The error that keeps `opening` from the file, 0 for none. An opening without rights disturbs nobody. */
    refusal(path: string, { rights, share }: Opening): number {
        const key = path.toLowerCase(), file = this.open.get(key);
        if (this.changing.has(key)) return SHARING_VIOLATION;
        if (!file) return 0;
        if (file.doomed) return ACCESS_DENIED;
        if (rights) for (const other of file.openings) {
            if (other.rights && ((rights & ~other.share) || (other.rights & ~share))) return SHARING_VIOLATION;
        }
        return 0;
    }

    /** Counts the file as open until the returned function is called, which tells whether the file must be deleted now. */
    enter(path: string, opening: Opening): () => boolean {
        const key = path.toLowerCase(), file = this.open.get(key) ?? { path, openings: new Set(), doomed: false };
        this.open.set(key, file);
        file.openings.add(opening);
        return () => {
            file.openings.delete(opening);
            if (opening.deletes) file.doomed = true;
            if (file.openings.size) return false;
            if (this.open.get(key) === file) this.open.delete(key);
            return file.doomed;
        };
    }

    /** Lets an open file go with its last opening. False when nobody has it open. */
    doom(path: string): boolean {
        const file = this.open.get(path.toLowerCase());
        if (file) file.doomed = true;
        return file !== undefined;
    }

    isDoomed(path: string): boolean { return this.open.get(path.toLowerCase())?.doomed === true; }

    /** Keeps everybody away from the files until the returned function is called. Undefined when one of them is in use. */
    claim(...paths: string[]): (() => void) | undefined {
        const keys = paths.map(path => path.toLowerCase());
        if (keys.some(key => this.changing.has(key) || this.inUse(key))) return undefined;
        for (const key of keys) this.changing.add(key);
        return () => { for (const key of keys) this.changing.delete(key); };
    }

    private inUse(key: string): boolean {
        const file = this.open.get(key);
        return file !== undefined && (file.doomed || [...file.openings].some(({ rights }) => rights !== 0));
    }

    /** The files that go with handles that the ending program has not closed. They count as closed from now on. */
    takeCondemned(): string[] {
        const files = [...this.open.values()].filter(file => file.doomed || [...file.openings].some(({ deletes }) => deletes));
        for (const { path } of files) this.open.delete(path.toLowerCase());
        return files.map(({ path }) => path);
    }

    /** The program is gone, and its handles with it. */
    clear(): void {
        this.open.clear();
        this.changing.clear();
    }
}