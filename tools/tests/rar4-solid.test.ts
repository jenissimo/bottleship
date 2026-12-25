import { expect, test } from 'bun:test';
import { BufferSource } from '@bottleship/formats/unpack';
import { extractRar4 } from '@bottleship/formats/rar';
import { crc32 } from '../../packages/formats/src/installer/binary';
import { decodeRar29, LzBits, rar4, text } from './helpers/rar4-fixture';

const first = (newTable = false) => ({ input: new LzBits().tables().put(65, 9).put(66, 9).put(67, 9).end(newTable), size: 3 });
const repeated = (tables = false) => {
    const bits = new LzBits();
    if (tables) bits.tables();
    // The first three-byte match reaches the previous file, then repeats that match.
    return { input: bits.put(271, 9).put(2, 6).put(258, 9).end(), size: 6 };
};

test('RAR29 solid files retain dictionary, Huffman tables and repeated matches', () => {
    for (const newTable of [false, true]) {
        expect(decodeRar29(first(newTable), repeated(newTable))).toEqual([text('ABC'), text('ABCABC')]);
    }
    expect(() => decodeRar29(repeated(true))).toThrow('invalid match');
    // A fresh decode cannot inherit another archive's history.
    expect(decodeRar29(first())).toEqual([text('ABC')]);
});

test('RAR29 solid boundaries enforce each input and output extent', () => {
    const a = first(), b = repeated();
    expect(() => decodeRar29(a, { ...b, size: 5 })).toThrow('invalid match');
    expect(() => decodeRar29(a, { ...b, size: 7 })).toThrow('size mismatch');
    expect(() => decodeRar29({ ...a, input: a.input.subarray(0, a.input.length - 2) }, b)).toThrow('truncated');
});

function archive(solid = true, secondCrc = crc32(text('ABCABC'))) {
    return new BufferSource(rar4([
        { name: 'first.txt', data: text('ABC'), packed: first().input, method: 0x35 },
        { name: 'second.txt', data: text('ABCABC'), packed: repeated().input, method: 0x35, flags: solid ? 16 : 0, crc: secondCrc },
    ]));
}

test('RAR4 extracts solid members in order and checks each decoded CRC', () => {
    const files = extractRar4(archive());
    expect([...files.keys()]).toEqual(['first.txt', 'second.txt']);
    expect(files.get('first.txt')).toEqual(text('ABC'));
    expect(files.get('second.txt')).toEqual(text('ABCABC'));
    expect(() => extractRar4(archive(true, 0))).toThrow('CRC mismatch for second.txt');
    expect(() => extractRar4(archive(false))).toThrow();
});
