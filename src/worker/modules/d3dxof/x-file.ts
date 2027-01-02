import { Inflate } from 'pako';
import { readXBinary, XBinaryFormatError } from './x-binary';
import { readXBinaryData } from './x-binary-data';
import type { XDataObject } from './x-data';
import type { XTemplate } from './x-templates';
import { readXText } from './x-text';

const MAX_DECOMPRESSED = 256 * 1024 * 1024;

function inflateXFile(bytes: Uint8Array, binary: boolean): Uint8Array {
    if (bytes.length < 20) throw new XBinaryFormatError('truncated compressed header');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const total = view.getUint32(16, true);
    if (total < 16 || total > MAX_DECOMPRESSED) throw new XBinaryFormatError('invalid decompressed size');
    let expected = 16;
    for (let at = 20; at < bytes.length;) {
        if (bytes.length - at < 6) throw new XBinaryFormatError('truncated compressed chunk');
        const size = view.getUint16(at, true), packed = view.getUint16(at + 2, true);
        if (!size || size > 32768 || packed <= 2 || packed > bytes.length - at - 4 || view.getUint16(at + 4, true) !== 0x4b43)
            throw new XBinaryFormatError('invalid MSZIP chunk');
        expected += size;
        at += 4 + packed;
    }
    if (expected !== total) throw new XBinaryFormatError('incorrect decompressed size');

    const out = new Uint8Array(total);
    out.set(bytes.subarray(0, 16));
    out.set(new TextEncoder().encode(binary ? 'bin ' : 'txt '), 8);
    let written = 16;
    for (let at = 20; at < bytes.length;) {
        const size = view.getUint16(at, true), packed = view.getUint16(at + 2, true);
        const end = written + size;
        const dictionary = written > 16 ? out.subarray(Math.max(16, written - 32768), written) : undefined;
        const inflater = new Inflate({ raw: true, chunkSize: size + 1, ...(dictionary ? { dictionary } : {}) });
        inflater.onData = chunk => {
            if (chunk.length > end - written) throw new XBinaryFormatError('MSZIP chunk exceeds declared size');
            out.set(chunk, written);
            written += chunk.length;
        };
        if (!inflater.push(bytes.subarray(at + 6, at + 4 + packed), true) || !inflater.ended || written !== end)
            throw new XBinaryFormatError('incomplete MSZIP chunk');
        at += 4 + packed;
    }
    return out;
}

export function readXFile(bytes: Uint8Array, templates: Map<string, XTemplate>): XDataObject[] {
    const format = String.fromCharCode(...bytes.subarray(8, 12));
    if (format === 'bzip' || format === 'tzip') bytes = inflateXFile(bytes, format === 'bzip');
    return format === 'bin ' || format === 'bzip' ? readXBinaryData(readXBinary(bytes), templates) : readXText(bytes, templates);
}
