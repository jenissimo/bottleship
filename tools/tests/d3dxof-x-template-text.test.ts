import { expect, test } from 'bun:test';
import { D3dxof } from '../../src/worker/modules/d3dxof';
import { readXTemplates } from '../../src/worker/modules/d3dxof/x-templates';
import { readXTemplateText } from '../../src/worker/modules/d3dxof/x-template-text';

const parse = (body: string) => readXTemplates(readXTemplateText(new TextEncoder().encode('xof 0303txt 0032' + body)));

test('text templates registered by D3DX yield the same declarations as binary ones', () => {
    const all = parse(`
        template FVFData { <B6E70A0E-8EF9-4e83-94AD-ECC8B0C04897> DWORD dwFVF; DWORD nDWords; array DWORD data[nDWords]; }
        // comment
        template SkinWeights { <6F0D123B-BAD2-4167-A0D0-80224F25FABB> STRING transformNodeName; array FLOAT m[4][4]; [ ... ] }
        template Box { <00000000-0000-0000-0000-000000000001> FVFData first; [ Mesh <3D82AB44-62DA-11CF-AB39-0020AF71E433>, FVFData ] }`);
    expect([...all.keys()]).toEqual(['fvfdata', 'skinweights', 'box']);
    const fvf = all.get('fvfdata')!;
    expect([...fvf.guid]).toEqual([0x0e, 0x0a, 0xe7, 0xb6, 0xf9, 0x8e, 0x83, 0x4e, 0x94, 0xad, 0xec, 0xc8, 0xb0, 0xc0, 0x48, 0x97]);
    expect(fvf.members[2]).toEqual({ name: 'data', type: 'DWORD', dimensions: ['nDWords'] });
    expect(all.get('skinweights')!.members[0].type).toBe('LPSTR');
    expect(all.get('skinweights')!.members[1].dimensions).toEqual([4, 4]);
    expect(all.get('skinweights')!.children).toBe('open');
    expect(all.get('box')!.children).toEqual(['Mesh', 'FVFData']);
});

test('names that Object.prototype also has stay names', () => {
    const all = parse(`
        template constructor { <00000000-0000-0000-0000-000000000002> DWORD toString; constructor valueOf; }`);
    expect([...all.keys()]).toEqual(['constructor']);
    expect(all.get('constructor')!.members.map(m => [m.type, m.name])).toEqual([['DWORD', 'toString'], ['constructor', 'valueOf']]);
});

test('text templates reject binary headers, stray characters and missing GUIDs', () => {
    expect(() => readXTemplateText(new TextEncoder().encode('xof 0303bin 0032'))).toThrow();
    expect(() => parse(' template A { ? }')).toThrow();
    expect(() => parse(' template A { DWORD x; }')).toThrow();
});

test('RegisterTemplates accepts a text template and uses it to read a text file', async () => {
    const memory = new Uint8Array(65536), view = new DataView(memory.buffer);
    let next = 0x2000, object = 0x100;
    const process = {
        getCurrentMemory: () => memory,
        addressSpace: { validateRange: (p: number, n: number) => p > 0 && p + n <= memory.length },
        memory: { alloc: (n: number) => { const p = next; next += (n + 3) & ~3; return p; }, free: () => {} },
    };
    const x: any = new D3dxof();
    x.initialize(process as any);
    x.install = () => true;
    x.make = (s: any) => { const p = object; object += 4; x.objects.set(p, s); return p; };
    x.exports.DirectXFileCreate({}, memory, [0x40]);
    const file = view.getUint32(0x40, true);
    const put = (at: number, text: string) => { memory.set(new TextEncoder().encode(text), at); return text.length; };
    const templates = put(0x500, 'xof 0303txt 0032\ntemplate Thing { <00000000-0000-0000-0000-000000000001> DWORD value; }');
    expect(x.call('file', 'RegisterTemplates', [file, 0x500, templates])).toBe(0);
    view.setUint32(0x80, 0x800, true);
    view.setUint32(0x84, put(0x800, 'xof 0303txt 0032\nThing first { 42; }'), true);
    expect(await x.call('file', 'CreateEnumObject', [file, 0x80, 2, 0x44])).toBe(0);
    expect(x.call('enum', 'GetNextDataObject', [view.getUint32(0x44, true), 0x48])).toBe(0);
    expect(x.call('data', 'GetData', [view.getUint32(0x48, true), 0, 0x54, 0x58])).toBe(0);
    expect(view.getUint32(view.getUint32(0x58, true), true)).toBe(42);
});
