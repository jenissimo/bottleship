const MAX_TABLES = 8;
const TABLE_BYTES = 1024;
const RECORD_HEADER = 8;

export function jumpTableWindows(code: Uint8Array, base: number, guest: Uint8Array, limit = guest.length): Uint8Array<ArrayBuffer> | undefined {
    limit = Math.min(limit, guest.length);
    let tables: Map<number, number> | undefined;
    let size = 0;
    for (let at = code.indexOf(0xff); at >= 0 && at + 7 <= code.length; at = code.indexOf(0xff, at + 1)) {
        const sib = code[at + 2];
        if (code[at + 1] !== 0x24 || (sib & 0xc7) !== 0x85 || sib === 0xa5) continue;
        const table = (code[at + 3] | code[at + 4] << 8 | code[at + 5] << 16 | code[at + 6] << 24) >>> 0;
        if (table >= base && table < base + code.length || table + 4 > limit) continue;
        if (tables?.has(table)) continue;
        const end = Math.min(table + TABLE_BYTES, limit);
        let cursor = table;
        for (; cursor + 4 <= end; cursor += 4) {
            const target = (guest[cursor] | guest[cursor + 1] << 8 | guest[cursor + 2] << 16 | guest[cursor + 3] << 24) >>> 0;
            if (target < base || target >= base + code.length) break;
        }
        if (cursor === table) continue;
        size += RECORD_HEADER + cursor - table;
        (tables ??= new Map()).set(table, cursor - table);
        if (tables.size === MAX_TABLES) break;
    }
    if (!tables) return;
    const records = new Uint8Array(size);
    const view = new DataView(records.buffer);
    let offset = 0;
    for (const [table, length] of tables) {
        view.setUint32(offset, table, true);
        view.setUint32(offset + 4, length, true);
        records.set(guest.subarray(table, table + length), offset + RECORD_HEADER);
        offset += RECORD_HEADER + length;
    }
    return records;
}
