export type XBinaryToken =
    | { kind: 'punct'; code: number }
    | { kind: 'name' | 'string'; value: string; bytes?: Uint8Array }
    | { kind: 'integer'; value: number }
    | { kind: 'guid'; value: Uint8Array }
    | { kind: 'integers' | 'floats'; value: number[] };

export class XBinaryFormatError extends Error {}

export function readXBinary(bytes: Uint8Array): XBinaryToken[] {
    if (bytes.length < 16) throw new XBinaryFormatError('truncated header');
    const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
    if (ascii(0, 4) !== 'xof ' || !/^\d{4}$/.test(ascii(4, 8)) || ascii(8, 12) !== 'bin ')
        throw new XBinaryFormatError('not an uncompressed binary x file');
    const floatSize = ascii(12, 16);
    if (floatSize !== '0032' && floatSize !== '0064') throw new XBinaryFormatError('invalid float size');
    const width = floatSize === '0032' ? 4 : 8;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let at = 16;
    const requireBytes = (count: number) => {
        if (count > bytes.length - at) throw new XBinaryFormatError('truncated record');
    };
    const u16 = () => { requireBytes(2); const value = view.getUint16(at, true); at += 2; return value; };
    const u32 = () => { requireBytes(4); const value = view.getUint32(at, true); at += 4; return value; };
    const out: XBinaryToken[] = [];
    while (at < bytes.length) {
        const code = u16();
        if (code === 1 || code === 2) {
            const length = u32();
            requireBytes(length);
            const raw = Uint8Array.from(bytes.subarray(at, at + length));
            const value = new TextDecoder('windows-1252').decode(raw);
            at += length;
            out.push({ kind: code === 1 ? 'name' : 'string', value, ...(code === 2 ? { bytes: raw } : {}) });
            if (code === 2 && bytes.length - at >= 4 && (view.getUint16(at, true) === 19 || view.getUint16(at, true) === 20) && view.getUint16(at + 2, true) === 0) {
                out.push({ kind: 'punct', code: view.getUint16(at, true) });
                at += 4;
            }
        } else if (code === 3) {
            out.push({ kind: 'integer', value: u32() });
        } else if (code === 5) {
            requireBytes(16);
            out.push({ kind: 'guid', value: bytes.slice(at, at + 16) });
            at += 16;
        } else if (code === 6 || code === 7) {
            const count = u32();
            const stride = code === 6 ? 4 : width;
            if (count > Math.floor((bytes.length - at) / stride)) throw new XBinaryFormatError('truncated list');
            const value: number[] = [];
            for (let i = 0; i < count; i++, at += stride)
                value.push(code === 6 ? view.getUint32(at, true) : width === 4 ? view.getFloat32(at, true) : view.getFloat64(at, true));
            out.push({ kind: code === 6 ? 'integers' : 'floats', value });
        } else if ((code >= 10 && code <= 20) || code === 31 || (code >= 40 && code <= 52)) {
            out.push({ kind: 'punct', code });
        } else {
            throw new XBinaryFormatError(`unknown token ${code}`);
        }
    }
    return out;
}
