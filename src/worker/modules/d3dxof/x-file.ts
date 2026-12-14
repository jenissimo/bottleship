import { readXBinary } from './x-binary';
import { readXBinaryData } from './x-binary-data';
import type { XDataObject } from './x-data';
import type { XTemplate } from './x-templates';
import { readXText } from './x-text';

export function readXFile(bytes: Uint8Array, templates: Map<string, XTemplate>): XDataObject[] {
    const binary = String.fromCharCode(...bytes.subarray(8, 12)) === 'bin ';
    return binary ? readXBinaryData(readXBinary(bytes), templates) : readXText(bytes, templates);
}
