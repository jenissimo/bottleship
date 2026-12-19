/** Guest code bytes as they were when a translation was made from them. */
export interface CodeSnapshot {
    readonly address: number;
    readonly bytes: Uint8Array;
}

interface Idle<T> {
    readonly module: T;
    readonly root: number;
    readonly code: readonly CodeSnapshot[];
    readonly layout: Layout<T>;
    readonly hash: number;
    readonly size: number;
}

/** Translations of one entry point that were made from the same addresses. */
interface Layout<T> {
    readonly code: readonly CodeSnapshot[];
    readonly byHash: Map<number, Idle<T>>;
}

// A guest that generates new code at one address never asks for the old layouts again,
// and every miss there hashes each remembered layout.
const LAYOUTS_PER_ROOT = 8;

export function holdsCode(memory: Uint8Array, { address, bytes }: CodeSnapshot): boolean {
    for (let i = 0; i < bytes.length; i++) if (memory[address + i] !== bytes[i]) return false;
    return true;
}

function sameAddresses(a: readonly CodeSnapshot[], b: readonly CodeSnapshot[]): boolean {
    return a.length === b.length &&
        a.every((piece, i) => piece.address === b[i].address && piece.bytes.length === b[i].bytes.length);
}

function hashCode(code: readonly CodeSnapshot[], memory?: Uint8Array): number {
    let hash = 0x811c9dc5;
    for (const { address, bytes } of code) {
        const source = memory ?? bytes, start = memory ? address : 0;
        for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ source[start + i], 0x01000193);
    }
    return hash;
}

/**
 * Translations unlinked because their code was written over, kept for when the same bytes
 * come back. Loops that patch their parameters into their own instructions cycle through a
 * small set of variants, many times a frame. The oldest are given up first.
 */
export class IdleTranslations<T> {
    private readonly byAge = new Map<T, Idle<T>>();
    private readonly byRoot = new Map<number, Layout<T>[]>();
    private used = 0;

    constructor(private readonly budget: number, private readonly release: (module: T) => void) {}

    get count(): number { return this.byAge.size; }

    add(module: T, root: number, code: readonly CodeSnapshot[], size: number): void {
        const hash = hashCode(code);
        const known = this.byRoot.get(root) ?? [];
        const same = known.find(layout => sameAddresses(layout.code, code));
        if (same) {
            const replaced = same.byHash.get(hash);
            if (replaced) this.discard(replaced);
        } else if (known.length >= LAYOUTS_PER_ROOT) {
            for (const idle of known[0].byHash.values()) this.discard(idle);
        }
        // A discard drops the layout and the root it empties.
        let layouts = this.byRoot.get(root);
        if (!layouts) this.byRoot.set(root, layouts = []);
        let layout = same && layouts.includes(same) ? same : undefined;
        if (!layout) layouts.push(layout = { code, byHash: new Map() });
        const idle = { module, root, code, layout, hash, size };
        layout.byHash.set(hash, idle);
        this.byAge.set(module, idle);
        this.used += size;
        for (const oldest of this.byAge.values()) {
            if (this.used <= this.budget) break;
            this.discard(oldest);
        }
    }

    /** The translation entered at `root` whose code is what memory holds now. It is no longer idle. */
    take(root: number, memory: Uint8Array): T | undefined {
        for (const layout of this.byRoot.get(root) ?? []) {
            const idle = layout.byHash.get(hashCode(layout.code, memory));
            if (!idle || !idle.code.every(piece => holdsCode(memory, piece))) continue;
            this.forget(idle);
            return idle.module;
        }
        return undefined;
    }

    clear(): void {
        for (const { module } of this.byAge.values()) this.release(module);
        this.byAge.clear();
        this.byRoot.clear();
        this.used = 0;
    }

    private discard(idle: Idle<T>): void {
        this.forget(idle);
        this.release(idle.module);
    }

    private forget({ module, root, layout, hash, size }: Idle<T>): void {
        this.byAge.delete(module);
        this.used -= size;
        layout.byHash.delete(hash);
        if (layout.byHash.size) return;
        const layouts = this.byRoot.get(root)!;
        layouts.splice(layouts.indexOf(layout), 1);
        if (!layouts.length) this.byRoot.delete(root);
    }
}
