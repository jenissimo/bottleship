/** Structures that Windows hands out together with everything they point to. */
import { encodeText } from "./guest";
import type { PointerSize } from "./struct";

export interface Structure { readonly address: number; readonly view: DataView }

/** A structure that is written from its start to its end. */
export interface Slots {
    readonly address: number;
    /** Members that take the space of a pointer each, whatever they are. */
    put(...values: number[]): void;
    /** A FILETIME. */
    time(value: bigint): void;
}

/** The content of one block of guest memory. What comes first is at its start. */
export class Block {
    private readonly parts: { readonly at: number; readonly data: Uint8Array }[] = [];
    private end = 0;

    constructor(private readonly address: number, readonly pointerSize: PointerSize) {}

    /** Returns the address that `data` gets. It can still be changed until `content` is asked for. */
    add(data: Uint8Array): number {
        const at = Math.ceil(this.end / this.pointerSize) * this.pointerSize;
        this.parts.push({ at, data });
        this.end = at + data.length;
        return this.address + at;
    }

    structure(size: number): Structure {
        const data = new Uint8Array(size);
        return { address: this.add(data), view: new DataView(data.buffer) };
    }

    point({ view }: Structure, offset: number, target: number): void {
        view.setUint32(offset, target >>> 0, true);
        if (this.pointerSize === 8) view.setUint32(offset + 4, Math.floor(target / 0x100000000), true);
    }

    /** Has `slots` members as long as a pointer, and `times` of 8 bytes. */
    slots(slots: number, times = 0): Slots {
        const structure = this.structure(slots * this.pointerSize + times * 8);
        let at = 0;
        return {
            address: structure.address,
            put: (...values) => {
                for (const value of values) {
                    this.point(structure, at, value);
                    at += this.pointerSize;
                }
            },
            time: value => {
                structure.view.setBigUint64(at, value, true);
                at += 8;
            },
        };
    }

    text(text: string, wide = false): number { return this.add(encodeText(text, wide)); }

    /** Pointers with a zero behind the last one. */
    list(targets: readonly number[]): number {
        const list = this.structure((targets.length + 1) * this.pointerSize);
        targets.forEach((target, i) => this.point(list, i * this.pointerSize, target));
        return list.address;
    }

    content(): Uint8Array {
        const content = new Uint8Array(this.end);
        for (const { at, data } of this.parts) content.set(data, at);
        return content;
    }
}

/** The content of a block at `address` that `fill` lays out. */
export function layOut(address: number, pointerSize: PointerSize, fill: (block: Block) => void): Uint8Array {
    const block = new Block(address, pointerSize);
    fill(block);
    return block.content();
}
