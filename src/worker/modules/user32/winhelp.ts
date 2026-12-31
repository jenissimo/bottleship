export interface HelpTopic { title: string; text: string }

const invalid = (): never => { throw new Error("Invalid WinHelp data"); };
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const word = (b: Uint8Array, i: number) => view(b).getUint16(i, true);
const long = (b: Uint8Array, i: number) => view(b).getUint32(i, true);
function part(b: Uint8Array, i: number, n: number): Uint8Array {
    if (i < 0 || n < 0 || i + n > b.length) invalid();
    return b.subarray(i, i + n);
}

function directory(bytes: Uint8Array) {
    const file = (offset: number) => part(bytes, offset + 9, long(bytes, offset + 4));
    const tree = file(long(bytes, 4));
    if (word(tree, 0) !== 0x293b) invalid();
    const size = word(tree, 4), levels = word(tree, 32);
    if (size < 256 || !levels || levels > 16) invalid();
    const page = (i: number) => part(tree, 38 + i * size, size);
    let id = word(tree, 26);
    for (let i = 1; i < levels; i++) id = word(page(id), 4);
    const files = new Map<string, number>(), seen = new Set<number>();
    while (id !== 0xffff) {
        if (seen.has(id)) invalid();
        seen.add(id);
        const leaf = page(id);
        let at = 8;
        for (let i = 0; i < word(leaf, 2); i++) {
            const end = leaf.indexOf(0, at);
            if (end < at || end - at > 255 || files.size > 65536) invalid();
            files.set(String.fromCharCode(...leaf.subarray(at, end)), long(leaf, end + 1));
            at = end + 5;
        }
        id = word(leaf, 6);
    }
    return (name: string) => file(files.get(name) ?? invalid());
}

function expand(data: Uint8Array, size: number): Uint8Array {
    const out = new Uint8Array(size);
    let written = 0;
    for (let p = 0; p < data.length && written < size;) {
        const flags = data[p++]!;
        for (let bit = 1; bit < 256 && p < data.length && written < size; bit *= 2) {
            if (!(flags & bit)) out[written++] = data[p++]!;
            else {
                const pair = word(data, p);
                p += 2;
                let from = written - (pair & 4095) - 1;
                if (from < 0) invalid();
                for (let n = 3 + (pair >>> 12); n && written < size; n--) out[written++] = out[from++]!;
            }
        }
    }
    return out.subarray(0, written);
}

function phrases(index: Uint8Array, image: Uint8Array) {
    const count = long(index, 4), size = long(index, 12), width = index[24]! & 15;
    if (long(index, 0) !== 1 || count > 32768 || size > 8388608 || width > 5) invalid();
    const data = image.length === size ? image : expand(image, size);
    const words: Uint8Array[] = [];
    let cursor = 28 * 8, start = 0;
    const bit = () => {
        if (cursor >= index.length * 8) invalid();
        return (index[cursor >> 3]! >> (cursor++ & 7)) & 1;
    };
    for (let i = 0; i < count; i++) {
        let n = 1;
        while (bit()) n += 1 << width;
        for (let b = 0; b < width; b++) n += bit() << b;
        words.push(part(data, start, n));
        start += n;
    }
    return (input: Uint8Array, length: number) => {
        if (length <= input.length) return input.subarray(0, length);
        const out = new Uint8Array(length);
        let at = 0;
        for (let i = 0; i < input.length; ) {
            const c = input[i++]!;
            if (!(c & 1) || (c & 3) === 1) {
                const key = c & 1 ? c * 64 + 64 + input[i++]! : c >> 1;
                const phrase = words[key] ?? invalid();
                out.set(phrase, at);
                at += phrase.length;
            } else if ((c & 7) === 3) {
                const n = (c >> 3) + 1;
                out.set(part(input, i, n), at);
                at += n;
                i += n;
            } else {
                const n = (c >> 4) + 1;
                out.fill(c & 8 ? 0 : 32, at, at + n);
                at += n;
            }
        }
        if (at !== length) invalid();
        return out;
    };
}

export function readWinHelp(bytes: Uint8Array): HelpTopic[] {
    try {
        if (long(bytes, 0) !== 0x35f3f) return [];
        const file = directory(bytes);
        const system = file("|SYSTEM"), data = file("|TOPIC");
        const flags = word(system, 10);
        if (word(system, 0) !== 0x036c || word(system, 2) !== 33 || (flags !== 4 && flags !== 8)) return [];
        const unpack = phrases(file("|PhrIndex"), file("|PhrImage"));
        const block = flags === 4 ? 4096 : 2048;
        const stride = 16384, count = Math.ceil(data.length / block);
        if (count > 2048) return [];
        const blocks = new Map<number, Uint8Array>();
        const read = (offset: number, n: number) => {
            const result = new Uint8Array(n);
            let index = Math.floor(offset / stride), pos = offset % stride;
            for (let at = 0; at < n; index++, pos = 0) {
                if (index >= count || index < 0) invalid();
                let page = blocks.get(index);
                if (!page) {
                    page = expand(data.subarray(index * block + 12, (index + 1) * block), stride);
                    blocks.set(index, page);
                }
                const chunk = page.subarray(pos, pos + n - at);
                if (!chunk.length) invalid();
                result.set(chunk, at);
                at += chunk.length;
            }
            return result;
        };
        const decoder = new TextDecoder("windows-1252");
        const topics: HelpTopic[] = [];
        let total = 0, records = 0;
        for (let p = long(data, 4); p !== 0xffffffff && p !== 0;) {
            const link = read(p - 12, 21);
            const size = long(link, 0), length = long(link, 4), next = long(link, 12), skip = long(link, 16);
            total += size + length;
            if (skip < 21 || size < skip || total > 33554432 || ++records > 100000 || (next && next <= p)) invalid();
            const decoded = unpack(read(p - 12, size).subarray(skip), length);
            if (link[20] === 2) {
                topics.push({ title: decoder.decode(decoded).split("\0", 1)[0]!.trim(), text: "" });
            } else if (topics.length && (link[20] === 32 || link[20] === 35)) {
                const line = decoder.decode(decoded).replace(/\0+/g, " ").replace(/ +([.,!?])/g, "$1").trim();
                if (line) topics[topics.length - 1]!.text += line + "\n";
            }
            p = next;
        }
        return topics.filter(t => t.title && t.text);
    } catch { return []; }
}
