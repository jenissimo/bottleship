import { expect, test } from 'bun:test';
import { BufferSource, type ExtractSink, type RandomAccessSource } from '@bottleship/formats/unpack';
import { extractRar4, extractRar4ToSink, parseRar4, rar4Files } from '@bottleship/formats/rar';
import { compressed, LzBits, rar4, text, type Member } from './helpers/rar4-fixture';

const files = (members: Member[]) => rar4Files([parseRar4(new BufferSource(rar4(members)))]);
const solid = (name: string): Member => ({ name, data: text('ABCABC'), packed: new LzBits().put(271, 9).put(2, 6).put(258, 9).end(), flags: 16, method: 0x35 });

/** Notes every call, such as `a<3 a:ABC a>true` for a file of three bytes. */
function journal(want = (_name: string) => true) {
    const calls: string[] = [];
    const sinkFor = ({ name }: { name: string }): ExtractSink | null => want(name) ? {
        begin(_path, size) { calls.push(`${name}<${size}`); },
        data(bytes) { calls.push(`${name}:${new TextDecoder().decode(bytes)}`); },
        end(ok) { calls.push(`${name}>${ok}`); },
    } : null;
    return { calls, sinkFor };
}

test('RAR4 sinks follow archive order for stored, empty and compressed files', () => {
    const members = [{ name: 'empty-dir', dir: true }, { name: 'stored', data: text('stored') }, { name: 'empty', data: text('') }, compressed('packed', 'ABC')];
    const { calls, sinkFor } = journal();
    extractRar4ToSink(files(members), sinkFor);
    expect(calls).toEqual(['stored<6', 'stored:stored', 'stored>true', 'empty<0', 'empty>true', 'packed<3', 'packed:ABC', 'packed>true']);
    const collected = extractRar4(new BufferSource(rar4(members)));
    expect([...collected].map(([name, bytes]) => [name, new TextDecoder().decode(bytes)])).toEqual([['empty-dir/', ''], ['stored', 'stored'], ['empty', ''], ['packed', 'ABC']]);
});

test('RAR4 decodes a file that is not wanted only as the history of a solid one', () => {
    const { calls, sinkFor } = journal(name => name === 'second');
    const members = files([compressed('alone', 'XYZ'), compressed('first', 'ABC'), { name: 'between', dir: true }, solid('second')]);
    const reads: string[] = [];
    for (const file of members) {
        const packed: RandomAccessSource = file.packed;
        file.packed = { size: packed.size, readRangeSync(start, end) { reads.push(file.name); return packed.readRangeSync(start, end); } };
    }
    extractRar4ToSink(members, sinkFor);
    expect(calls).toEqual(['second<6', 'second:ABCABC', 'second>true']);
    expect(reads).toEqual(['first', 'second']);
});

test('RAR4 tells the sink about a bad checksum and stops there', () => {
    for (const bad of [{ name: 'bad', data: text('bad'), crc: 0 }, { ...compressed('bad', 'bad'), crc: 0 }]) {
        const { calls, sinkFor } = journal();
        expect(() => extractRar4ToSink(files([compressed('good', 'ABC'), bad, compressed('later', 'XYZ')]), sinkFor)).toThrow('CRC mismatch for bad');
        expect(calls).toEqual(['good<3', 'good:ABC', 'good>true', 'bad<3', 'bad:bad', 'bad>false']);
    }
    // History that nobody asked for is checked as well.
    expect(() => extractRar4ToSink(files([{ ...compressed('first', 'ABC'), crc: 0 }, solid('second')]), journal(name => name === 'second').sinkFor)).toThrow('CRC mismatch for first');
});

test('RAR4 closes the sink when the data is damaged or the consumer fails', () => {
    const { calls, sinkFor } = journal();
    const damaged = { ...compressed('cut', 'ABC'), packed: compressed('cut', 'ABC').packed!.subarray(0, 100) };
    expect(() => extractRar4ToSink(files([damaged, compressed('later', 'XYZ')]), sinkFor)).toThrow('truncated');
    expect(calls).toEqual(['cut<3', 'cut>false']);
    const ends: boolean[] = [];
    expect(() => extractRar4ToSink(files([compressed('first', 'ABC'), compressed('second', 'XYZ')]),
        () => ({ begin() {}, data() { throw new Error('consumer refused'); }, end(ok) { ends.push(ok); } }))).toThrow('consumer refused');
    expect(ends).toEqual([false]);
});

test('RAR4 refuses duplicate, encrypted, split and unsupported members before extraction', () => {
    const invalid: Array<[Member, string]> = [
        [{ name: 'GOOD', data: text('x') }, 'duplicate'], [{ name: 'bad', flags: 4 }, 'encrypted'],
        [{ name: 'bad', flags: 1 }, 'does not continue'], [{ name: 'bad', flags: 2 }, 'volume 2 of the set is missing'],
        [{ name: 'bad', method: 0x36 }, 'unsupported coding'], [{ name: 'bad', method: 0x35, version: 20 }, 'unsupported coding'],
        [{ name: 'bad', method: 0x30, flags: 16 }, 'stored members in solid groups'], [{ name: 'bad', data: text('x'), size: 2 }, 'size mismatch'],
    ];
    for (const [member, reason] of invalid) expect(() => files([compressed('good', 'ABC'), member])).toThrow(reason);
    expect(() => files([solid('orphan')])).toThrow('without preceding');
});

test('RAR4 refuses to collect a very large file in memory', () => {
    const archive = rar4([{ ...compressed('large', 'A'), size: 512 * 1024 * 1024 + 1 }]);
    expect(() => extractRar4(new BufferSource(archive))).toThrow('large is too large');
});
