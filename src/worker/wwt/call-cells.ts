/** The cells of a module, one after another, and the function each stands for. */
export interface ModuleCells {
    readonly address: number;
    readonly targets: Uint32Array;
}

/**
 * Copies of single lookup entries. A module has one for each function of another module that its
 * indirect calls mostly go to, and reads it in place of the lookup, which would have to wait for the
 * target. So whoever changes an entry has to tell this class in the same turn.
 */
export class CallCells {
    /** By page and address of the function: where its cells are. */
    private readonly cells = new Map<number, Map<number, number[]>>();

    constructor(private readonly words: Uint32Array) {}

    add({ address, targets }: ModuleCells, lookup: (pc: number) => number): void {
        targets.forEach((pc, i) => {
            const page = pc >>> 12;
            let functions = this.cells.get(page);
            if (!functions) this.cells.set(page, functions = new Map());
            const at = address + i * 4, places = functions.get(pc);
            if (places) places.push(at); else functions.set(pc, [at]);
            this.words[at / 4] = lookup(pc);
        });
    }

    remove({ address, targets }: ModuleCells): void {
        targets.forEach((pc, i) => {
            const functions = this.cells.get(pc >>> 12)!, left = functions.get(pc)!.filter(at => at !== address + i * 4);
            if (left.length) functions.set(pc, left); else functions.delete(pc);
            if (!functions.size) this.cells.delete(pc >>> 12);
        });
    }

    set(pc: number, slot: number): void {
        const places = this.cells.get(pc >>> 12)?.get(pc);
        if (places) for (const at of places) this.words[at / 4] = slot;
    }

    clearPage(page: number): void {
        const functions = this.cells.get(page);
        if (functions) for (const places of functions.values()) for (const at of places) this.words[at / 4] = 0;
    }
}