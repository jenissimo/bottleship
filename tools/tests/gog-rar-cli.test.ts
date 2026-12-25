import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BufferSource, ZipArchive } from '@bottleship/formats/zip';
import type { InnoParseResult } from '@bottleship/formats/inno';
import type { UnpackDecoder } from '@bottleship/formats/unpack';
import { discoverGogRarParts, planGogRarLayout, installGogRar, synthesizeInstalledGog, packInstalledGog, publishGogBundle } from '../internal/gog-rar';
import { rar4, rar4Volumes, text } from './helpers/rar4-fixture';

interface File { name: string; body?: string; directory?: boolean; flags?: number; }
const rar = (entries: File[]) => rar4(entries.map(e => ({ name: e.name, data: text(e.body ?? ''), dir: e.directory, flags: e.flags })));
function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'gog-rar-'));
    const installer = join(dir, 'setup_fixture.exe');
    writeFileSync(installer, 'Inno metadata supplied by the parser fixture');
    return { dir, installer, part: (number: number, entries: File[]) => writeFileSync(join(dir, `setup_fixture-${number}.bin`), rar(entries)) };
}
const codec = {} as UnpackDecoder; // Stored fixtures never request the real PPM backend.
const parsed = {
    header: { appName: 'Installer Name', appVersion: '1', appPublisher: 'Fixture Publisher' },
    files: [],
    version: { isUnicode: () => true },
    registryEntries: [{ hive: 2, key: 'Software\\Fixture', name: 'Location', type: 1, value: new Uint8Array(Buffer.from('{app}\\\0', 'utf16le')) }],
    directories: [{ name: '{app}\\emptyFromInstaller' }],
    icons: [{ filename: '{app}\\game.exe', parameters: '--icon-argument' }],
} as unknown as InnoParseResult;

test('old GOG independent RAR parts install game + support/app overlay, preserve dirs and use installer metadata', async () => {
    const f = fixture();
    try {
        f.part(1, [
            { name: 'game/game.exe', body: 'game' }, { name: 'game/options.ini', body: 'old' },
            { name: 'game/emptyFromArchive', directory: true },
            { name: 'game/goggame-123.info', body: JSON.stringify({ name: 'Metadata Name', gameId: '123', playTasks: [{ isPrimary: true, path: 'game.exe', arguments: '--info-argument' }] }) },
            { name: '__unpacker/helper.exe', body: 'must not install' },
        ]);
        f.part(2, [{ name: 'support/app/options.ini', body: 'installed bytes' }, { name: 'support/alternative/options.ini', body: 'not the default' }]);
        const parts = discoverGogRarParts(f.installer)!;
        expect(parts.map(files => files.length)).toEqual([5, 2]);
        const app = installGogRar(parts, planGogRarLayout(parts), join(f.dir, 'extract'), codec);
        expect(readFileSync(join(app, 'options.ini'), 'utf8')).toBe('installed bytes');
        expect(existsSync(join(app, '__unpacker'))).toBe(false);
        expect(existsSync(join(app, 'support'))).toBe(false);
        const synth = await synthesizeInstalledGog(app, parsed, { os: 'winxp', ramMB: 256 }, {
            '123': { manifest: { emulator: { screenResolution: { width: 800, height: 600, bpp: 32 } } } },
        });
        expect(synth.manifest.entrypoint).toBe('rom/Games/gog-123/game.exe');
        expect(synth.manifest.args).toBe('--info-argument');
        expect(synth.manifest.gameId).toBe('gog:123');
        expect(synth.manifest.name).toBe('Metadata Name');
        expect((synth.manifest.emulator as any).createDirs).toEqual(['C:\\Games\\gog-123\\emptyFromArchive', 'C:\\Games\\gog-123\\emptyFromInstaller']);
        expect((synth.manifest.emulator as any).screenResolution.width).toBe(800);
        expect(synth.registry).toEqual([{ root: 'HKLM', path: 'Software\\Fixture', values: [{ name: 'Location', type: 'REG_SZ', data: 'C:\\Games\\gog-123\\' }] }]);
        const output = join(f.dir, 'game.wgb');
        await packInstalledGog(app, output, synth, false);
        const original = readFileSync(output);
        const zip = new ZipArchive(new BufferSource(original)); await zip.init();
        expect(new TextDecoder().decode(await zip.readEntry(zip.getEntry('rom/Games/gog-123/options.ini')!))).toBe('installed bytes');
        expect(zip.getEntry('rom/Games/gog-123/goggame-123.info')).toBeUndefined();
        expect(JSON.parse(new TextDecoder().decode(await zip.readEntry(zip.getEntry('manifest.json')!)))).toEqual(synth.manifest);
        await expect(packInstalledGog(app, output, synth, false)).rejects.toThrow('already exists');
        expect(readFileSync(output)).toEqual(original);
        expect(() => installGogRar(parts, planGogRarLayout(parts), join(f.dir, 'extract'), codec)).toThrow('already exists');
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('one archive over several numbered volumes installs like independent ones, and an incomplete set is refused', () => {
    const f = fixture();
    try {
        const data = Uint8Array.from({ length: 5000 }, (_, i) => i);
        const volumes = rar4Volumes({ name: 'game/data.pak', data }, [100, 4000], [{ name: 'game/game.exe', data: text('game') }], [{ name: 'support/app/options.ini', data: text('installed') }]);
        const write = (i: number) => writeFileSync(join(f.dir, `setup_fixture-${i + 1}.bin`), volumes[i]!);
        write(0); write(1);
        expect(() => discoverGogRarParts(f.installer)).toThrow('volume 3 of the set is missing');
        write(2);
        f.part(4, [{ name: 'game/extra.txt', body: 'an archive of its own' }]);
        const parts = discoverGogRarParts(f.installer)!;
        const app = installGogRar(parts, planGogRarLayout(parts), join(f.dir, 'extract'), codec);
        expect(new Uint8Array(readFileSync(join(app, 'data.pak')))).toEqual(data);
        expect(readdirSync(app).sort()).toEqual(['data.pak', 'extra.txt', 'game.exe', 'options.ini']);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('missing/duplicate parts, split members and helper-only layouts are refused before publication', () => {
    for (const which of ['gap', 'duplicate', 'split', 'helpers', 'collision']) {
        const f = fixture();
        try {
            f.part(which === 'gap' ? 2 : 1, [{ name: which === 'helpers' ? '__unpacker/helper.exe' : 'game/game.exe', body: 'game', flags: which === 'split' ? 1 : 0 }]);
            if (which === 'duplicate') writeFileSync(join(f.dir, 'setup_fixture-01.bin'), rar([{ name: 'game/other.exe', body: 'x' }]));
            if (which === 'collision') f.part(2, [{ name: 'game/GAME.EXE', body: 'different' }]);
            expect(() => { const parts = discoverGogRarParts(f.installer)!; planGogRarLayout(parts); }).toThrow();
            expect(existsSync(join(f.dir, 'extract'))).toBe(false);
        } finally { rmSync(f.dir, { recursive: true, force: true }); }
    }
});

test('standard Inno BIN siblings are left to the existing Inno path; icons remain the fallback without GOG metadata', async () => {
    const f = fixture();
    try {
        writeFileSync(join(f.dir, 'setup_fixture-1.bin'), 'not RAR: standard Inno slice');
        expect(discoverGogRarParts(f.installer)).toBeNull();
        rmSync(join(f.dir, 'setup_fixture-1.bin'));
        f.part(1, [{ name: 'game/game.exe', body: 'game' }]);
        const parts = discoverGogRarParts(f.installer)!;
        const app = installGogRar(parts, planGogRarLayout(parts), join(f.dir, 'extract'), codec);
        const synth = await synthesizeInstalledGog(app, parsed, {}, {});
        expect(synth.manifest.args).toBe('--icon-argument');
        expect(synth.manifest.entrypoint).toBe('rom/Games/app-installer-name/game.exe');
        const missing = { ...parsed, icons: [{ filename: '{app}\\missing.exe', parameters: '' }] } as unknown as InnoParseResult;
        await expect(synthesizeInstalledGog(app, missing, {}, {})).rejects.toThrow('entrypoint is absent');
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('installation folds parent directory casing and omits absent createDirs', async () => {
    const f = fixture();
    try {
        f.part(1, [{ name: 'game/game.exe', body: 'game' }, { name: 'game/Data/a.bin', body: 'a' }, { name: 'game/data/b.bin', body: 'b' }]);
        const parts = discoverGogRarParts(f.installer)!;
        const layout = planGogRarLayout(parts);
        expect(layout.files).toContain('Data/a.bin');
        expect(layout.files).toContain('Data/b.bin');
        const app = installGogRar(parts, layout, join(f.dir, 'extract'), codec);
        expect(readdirSync(app).filter(name => name.toLowerCase() === 'data')).toEqual(['Data']);
        const synth = await synthesizeInstalledGog(app, { ...parsed, directories: [] }, {}, {});
        expect(Object.hasOwn(synth.manifest.emulator as object, 'createDirs')).toBe(false);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('native exclusive publication supports Unicode and refuses a concurrent stale output unchanged', async () => {
    const f = fixture();
    try {
        const pending = join(f.dir, 'черновик-游戏.partial'), output = join(f.dir, 'готово-游戏.wgb');
        writeFileSync(pending, 'complete fixture bytes');
        await publishGogBundle(pending, output);
        expect(readFileSync(output, 'utf8')).toBe('complete fixture bytes');
        expect(existsSync(pending)).toBe(false);
        writeFileSync(pending, 'must never replace existing bytes');
        await expect(publishGogBundle(pending, output)).rejects.toThrow();
        expect(readFileSync(output, 'utf8')).toBe('complete fixture bytes');
        expect(readFileSync(pending, 'utf8')).toBe('must never replace existing bytes');
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('failed disk pack closes its writer and removes only its private partial file', async () => {
    const f = fixture();
    try {
        const output = join(f.dir, 'failed.wgb');
        const synth = { manifest: {}, registry: [], paths: ['missing.bin'] } as unknown as Awaited<ReturnType<typeof synthesizeInstalledGog>>;
        await expect(packInstalledGog(f.dir, output, synth, false)).rejects.toThrow();
        expect(existsSync(output)).toBe(false);
        expect(readdirSync(f.dir).filter(name => name.includes('.partial-'))).toEqual([]);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
