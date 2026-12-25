import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BufferSource, type RandomAccessSource } from '@bottleship/formats/unpack';
import { extractRar4ToSink, parseRar4, rar4Files, volumeName } from '@bottleship/formats/rar';
import { compressed, rar4, rar4Volumes, text } from './helpers/rar4-fixture';

const files = (volumes: Uint8Array[], wrap = (source: RandomAccessSource) => source) =>
    rar4Files(volumes.map(bytes => parseRar4(wrap(new BufferSource(bytes)))));

function extract(volumes: ReturnType<typeof files>): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array[]>();
    extractRar4ToSink(volumes, ({ name }) => ({ begin() { out.set(name, []); }, data(bytes) { out.get(name)!.push(bytes.slice()); }, end() {} }));
    return new Map([...out].map(([name, chunks]) => [name, new Uint8Array(Buffer.concat(chunks))]));
}

const large = Uint8Array.from({ length: 2_500_000 }, (_, i) => i * 7 + (i >>> 8));

test('a stored file that is split over three volumes comes out whole and is read by small ranges', () => {
    let longest = 0;
    const set = files(rar4Volumes({ name: 'big.bin', data: large }, [1_000, 1_800_000], [{ name: 'first', data: text('1') }], [{ name: 'last', data: text('2') }]),
        source => ({ size: source.size, readRangeSync(start, end) { longest = Math.max(longest, end - start); return source.readRangeSync(start, end); } }));
    expect(set.map(file => [file.name, file.packedSize])).toEqual([['first', 1], ['big.bin', large.length], ['last', 1]]);
    const out = extract(set);
    expect(out.get('big.bin')).toEqual(large);
    expect(out.get('last')).toEqual(text('2'));
    expect(longest).toBeLessThanOrEqual(1 << 20);
});

test('a compressed file continues in the next volume at any byte', () => {
    const member = compressed('text', 'some text for a volume set');
    for (const cut of [1, 100, member.packed!.length - 1]) {
        expect(extract(files(rar4Volumes(member, [cut]))).get('text')).toEqual(member.data!);
    }
});

test('the checksum covers the file with all its parts', () => {
    expect(() => extract(files(rar4Volumes({ name: 'big.bin', data: large, crc: 1 }, [1_000])))).toThrow('CRC mismatch for big.bin');
});

test('an incomplete or misordered set is refused before extraction', () => {
    const [one, two, three] = rar4Volumes({ name: 'big.bin', data: large }, [1_000, 2_000]) as [Uint8Array, Uint8Array, Uint8Array];
    expect(() => files([one])).toThrow('volume 2 of the set is missing');
    expect(() => files([one, two])).toThrow('volume 3 of the set is missing');
    expect(() => files([one, three])).toThrow('expected volume 2 of the set, found volume 3');
    expect(() => files([two, three])).toThrow('expected volume 1 of the set, found volume 2');
    const [, stranger] = rar4Volumes({ name: 'other.bin', data: large }, [1_000]) as [Uint8Array, Uint8Array];
    expect(() => files([one, stranger])).toThrow('volume 2 does not continue the one before it');
    // The set goes on even when no file is cut at the end of the volume.
    expect(() => files([rar4([{ name: 'a', data: text('a') }], { number: 0, more: true })])).toThrow('volume 2 of the set is missing');
});

test('volume names follow each naming scheme', () => {
    expect([1, 9].map(i => volumeName('game.part1.rar', i))).toEqual(['game.part2.rar', 'game.part10.rar']);
    expect(volumeName('game.part01.rar', 1)).toBe('game.part02.rar');
    expect([1, 9].map(i => volumeName('setup_game_2.0-1.bin', i))).toEqual(['setup_game_2.0-2.bin', 'setup_game_2.0-10.bin']);
    expect([1, 2, 100, 101].map(i => volumeName('game-1.rar', i))).toEqual(['game-1.r00', 'game-1.r01', 'game-1.r99', 'game-1.s00']);
    expect(volumeName('game.exe', 1)).toBeNull();
});

test('rar-extract follows a set from its first volume and names a missing one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rar4-volumes-'));
    const run = (first: string, out: string) => spawnSync(process.execPath, [join(import.meta.dir, '../rar-extract.ts'), join(dir, first), join(dir, out)], { encoding: 'utf8' });
    try {
        const volumes = rar4Volumes({ name: 'data/big.bin', data: large }, [1_000, 2_000], [{ name: 'empty', dir: true }]);
        ['set.rar', 'set.r00', 'set.r01'].forEach((name, i) => writeFileSync(join(dir, name), volumes[i]!));
        ['set-1.bin', 'set-2.bin'].forEach((name, i) => writeFileSync(join(dir, name), volumes[i]!));
        expect(run('set.rar', 'whole').status).toBe(0);
        expect(new Uint8Array(readFileSync(join(dir, 'whole/data/big.bin')))).toEqual(large);
        expect(existsSync(join(dir, 'whole/empty'))).toBe(true);
        const broken = run('set-1.bin', 'broken');
        expect(broken.status).toBe(1);
        expect(broken.stderr).toContain('missing volume');
        expect(broken.stderr).toContain('set-3.bin');
        expect(existsSync(join(dir, 'broken'))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});
