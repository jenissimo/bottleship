/** Finds the recursive tree builder of OPCODE in the code of a module. See descriptor.ts. */

export interface Routine {
    /** The first eight bytes. */
    start: string;
    bytes: number;
    /** Offsets of the 32-bit fields that hold an address, which differ between programs. */
    fields: readonly number[];
    /** FNV-1a of the routine with these fields set to zero. */
    hash: number;
}

/** The routines of one revision of the library, as one compiler built them. */
export interface Revision {
    /** Split, Subdivide and _BuildHierarchy, which the linker leaves next to each other. */
    hierarchy: Routine;
    /** Where _BuildHierarchy begins in it. */
    build: number;
    /** The field with the address of the counter of nodes. */
    counter: number;
    /** The fields with the address of the constant 0.5. */
    halves: readonly number[];
    /** The builder's virtual functions from the second one on: ComputeGlobalBox, */
    globalBox: Routine;
    /** which calls AABB::Add from here, */
    addBoxCall: number;
    addBox: Routine;
    /** two overloads of GetSplittingValue, GetSplittingValues, each with the field that names 0.5, */
    values: readonly (Routine & { half: number })[];
    /** and ValidateSubdivision. */
    validate: Routine;
}

export const REVISION: Revision = {
    hierarchy: {
        start: '53558b6c24108b45', bytes: 0x7ce, hash: 0x7591672b,
        fields: [0xe6, 0x1e6, 0x296, 0x324, 0x334, 0x356, 0x366, 0x388, 0x398, 0x3a6, 0x41e, 0x54b, 0x56e, 0x589, 0x5b5, 0x612],
    },
    build: 0x610,
    counter: 0x612,
    halves: [0xe6, 0x3a6, 0x41e],
    globalBox: { start: '53558be98b4c240c', bytes: 0x7f, hash: 0xab8b8d9f, fields: [0x66] },
    addBoxCall: 0x66,
    addBox: { start: '83ec248b018b5104', bytes: 0x110, hash: 0x67896399, fields: [] },
    values: [
        { start: '8b44240c8b4c2410', bytes: 0x18, hash: 0x1973cfc3, fields: [0x11], half: 0x11 },
        { start: '8b4424048b49488d', bytes: 0x21, hash: 0x3cb051ce, fields: [0x1a], half: 0x1a },
        { start: '83ec0c8b49488b44', bytes: 0x5a, hash: 0x04b76709, fields: [0x28], half: 0x28 },
    ],
    validate: { start: '8b41043b4424081b', bytes: 0xe, hash: 0x5ea4dee2, fields: [] },
};

export interface TreeBuilder {
    /** The entry of _BuildHierarchy. */
    entry: number;
    /** The counter of nodes, the constant 0.5, and the builder's virtual functions from the second one on. */
    sites: readonly number[];
}

export function routineHash(code: Uint8Array, at: number, bytes: number, fields: readonly number[]): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < bytes; i++) {
        const field = fields.some(offset => i >= offset && i < offset + 4);
        hash = Math.imul(hash ^ (field ? 0 : code[at + i]!), 0x01000193);
    }
    return hash >>> 0;
}

const matches = (code: Uint8Array, at: number, { bytes, fields, hash }: Routine): boolean =>
    at >= 0 && at + bytes <= code.length && routineHash(code, at, bytes, fields) === hash;

function find(code: Uint8Array, routine: Routine): number {
    const start = Uint8Array.from(routine.start.match(/../g)!, byte => parseInt(byte, 16));
    for (let at = code.indexOf(start[0]!); at !== -1; at = code.indexOf(start[0]!, at + 1)) {
        if (start.every((byte, i) => code[at + i] === byte) && matches(code, at, routine)) return at;
    }
    return -1;
}

/** `code` is one section of the image, at the address `base`. */
export function findTreeBuilder(code: Uint8Array, base: number, revision: Revision = REVISION): TreeBuilder | null {
    const hierarchy = find(code, revision.hierarchy);
    if (hierarchy < 0) return null;
    const globalBox = find(code, revision.globalBox);
    const values = revision.values.map(routine => find(code, routine));
    const validate = find(code, revision.validate);
    if ([globalBox, ...values, validate].some(at => at < 0)) return null;
    const view = new DataView(code.buffer, code.byteOffset, code.byteLength);
    const call = globalBox + revision.addBoxCall;
    if (!matches(code, call + 4 + view.getInt32(call, true), revision.addBox)) return null;
    const halves = [...revision.halves.map(offset => hierarchy + offset), ...revision.values.map((routine, i) => values[i]! + routine.half)]
        .map(at => view.getUint32(at, true));
    if (halves.some(address => address !== halves[0])) return null;
    return {
        entry: base + hierarchy + revision.build,
        sites: [view.getUint32(hierarchy + revision.counter, true), halves[0]!, ...[globalBox, ...values, validate].map(at => base + at)],
    };
}
