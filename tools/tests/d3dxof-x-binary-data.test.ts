import { expect, test } from 'bun:test';
import { deflateRaw } from 'pako';
import { readXFile } from '../../src/worker/modules/d3dxof/x-file';
import type { XTemplate } from '../../src/worker/modules/d3dxof/x-templates';

const member = (spec: string) => {
    const [type, name, ...dimensions] = spec.split(' ');
    return {type, name, dimensions: dimensions.map(d => /^\d+$/.test(d) ? Number(d) : d)};
};
const template = (name: string, ...members: string[]): [string, XTemplate] =>
    [name.toLowerCase(), {name, guid: new Uint8Array(16).fill(name.length), members: members.map(member), children: 'open'}];
const templates = () => new Map([
    template('Header', 'WORD major', 'WORD minor', 'DWORD flags'),
    template('Vector', 'FLOAT x', 'FLOAT y', 'FLOAT z'),
    template('Coords2d', 'FLOAT u', 'FLOAT v'),
    template('Matrix4x4', 'FLOAT matrix 16'),
    template('ColorRGBA', 'FLOAT red', 'FLOAT green', 'FLOAT blue', 'FLOAT alpha'),
    template('ColorRGB', 'FLOAT red', 'FLOAT green', 'FLOAT blue'),
    template('Material', 'ColorRGBA faceColor', 'FLOAT power', 'ColorRGB specularColor', 'ColorRGB emissiveColor'),
    template('TextureFilename', 'LPSTR filename'),
    template('MeshFace', 'DWORD nFaceVertexIndices', 'DWORD faceVertexIndices nFaceVertexIndices'),
    template('Mesh', 'DWORD nVertices', 'Vector vertices nVertices', 'DWORD nFaces', 'MeshFace faces nFaces'),
    template('MeshMaterialList', 'DWORD nMaterials', 'DWORD nFaceIndexes', 'DWORD faceIndexes nFaceIndexes'),
    template('MeshTextureCoords', 'DWORD nTextureCoords', 'Coords2d textureCoords nTextureCoords'),
    template('FrameTransformMatrix', 'Matrix4x4 frameMatrix'),
    template('Frame'),
]);

const text = `xof 0303txt 0032
Header { 1; 0; 1; }
Material Red { 0.5; 0.25; 0.125; 1.0;; 20.0; 0.9; 0.8; 0.7;; 0.0; 0.0; 0.0;; TextureFilename { "T1.BMP"; } }
Frame Box {
  FrameTransformMatrix { 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, -0.5, 7.25, 0.125, 1.0;; }
  Mesh BoxMesh {
    4; -1.5; 0.0; -2.0;, 1.5; 0.0; -2.0;, 1.5; 3.0; 2.0;, -1.5; 3.0; 2.0;;
    2; 3; 0, 1, 2;, 3; 0, 2, 3;;
    MeshMaterialList { 1; 2; 0, 0;; { Red } }
    MeshTextureCoords { 4; 0.0; 1.0;, 1.0; 1.0;, 1.0; 0.0;, 0.0; 0.0;; }
  }
}
`;

const binary = (bits: '0032' | '0064' = '0032') => {
    const out: number[] = [...new TextEncoder().encode(`xof 0303bin ${bits}`)];
    const word = (v: number) => out.push(v & 255, v >> 8 & 255);
    const dword = (v: number) => { word(v & 0xffff); word(v >>> 16); };
    const name = (s: string) => { word(1); dword(s.length); out.push(...new TextEncoder().encode(s)); };
    const string = (s: string) => { word(2); dword(s.length); out.push(...new TextEncoder().encode(s)); dword(20); };
    const ints = (...v: number[]) => { word(6); dword(v.length); v.forEach(dword); };
    const floats = (...v: number[]) => {
        word(7); dword(v.length);
        for (const f of v) {
            const b = new Uint8Array(bits === '0032' ? 4 : 8), d = new DataView(b.buffer);
            if (bits === '0032') d.setFloat32(0, f, true); else d.setFloat64(0, f, true);
            out.push(...b);
        }
    };
    const open = () => word(10), close = () => word(11);
    name('Header'); open(); ints(1, 0); word(3); dword(1); close();
    name('Material'); name('Red'); open(); floats(0.5, 0.25, 0.125, 1, 20); floats(0.9, 0.8, 0.7, 0, 0, 0);
    name('TextureFilename'); open(); string('T1.BMP'); close(); close();
    name('Frame'); name('Box'); open();
    name('FrameTransformMatrix'); open(); floats(1, 0, 0, 0, 0, 1, 0, 0); floats(0, 0, 1, 0, -0.5, 7.25, 0.125, 1); close();
    name('Mesh'); name('BoxMesh'); open(); ints(4); floats(-1.5, 0, -2, 1.5, 0, -2, 1.5, 3, 2, -1.5, 3, 2);
    ints(2, 3, 0, 1, 2, 3, 0, 2, 3);
    name('MeshMaterialList'); open(); ints(1, 2, 0, 0); open(); name('Red'); close(); close();
    name('MeshTextureCoords'); open(); ints(4); floats(0, 1, 1, 1, 1, 0, 0, 0); close();
    close(); close();
    return Uint8Array.from(out);
};

const compress = (bytes: Uint8Array, format: string, chunk: number) => {
    const body = bytes.subarray(16), out: number[] = [...bytes.subarray(0, 8), ...new TextEncoder().encode(format), ...bytes.subarray(12, 16)];
    const dword = (v: number) => out.push(v & 255, v >> 8 & 255, v >> 16 & 255, v >>> 24);
    dword(bytes.length);
    for (let at = 0; at < body.length; at += chunk) {
        const part = body.subarray(at, at + chunk);
        const dictionary = at ? body.subarray(Math.max(0, at - 32768), at) : undefined;
        const packed = deflateRaw(part, dictionary ? {dictionary} : {});
        out.push(part.length & 255, part.length >> 8, (packed.length + 2) & 255, (packed.length + 2) >> 8, 0x43, 0x4b, ...packed);
    }
    return Uint8Array.from(out);
};

test('binary files produce the same data objects as the equivalent text file', () => {
    const expected = readXFile(new TextEncoder().encode(text), templates());
    expect(expected.map(o => o.type)).toEqual(['Header', 'Material', 'Frame']);
    expect(readXFile(binary(), templates())).toEqual(expected);
    expect(readXFile(binary('0064'), templates())).toEqual(expected);
    const mesh = expected[2].children[1] as Exclude<typeof expected[2]['children'][number], {reference: string}>;
    expect(mesh.name).toBe('BoxMesh');
    expect(mesh.children[0]).toMatchObject({type: 'MeshMaterialList', children: [{reference: 'Red'}]});
    expect(mesh.members.map(m => [m.name, m.size])).toEqual([['nVertices', 4], ['vertices', 48], ['nFaces', 4], ['faces', 32]]);
    expect(expected[1].children[0]).toMatchObject({strings: [{offset: 0, value: 'T1.BMP'}]});
});

test('MSZIP compressed binary and text files inflate across chunks', () => {
    const expected = readXFile(new TextEncoder().encode(text), templates());
    expect(readXFile(compress(binary(), 'bzip', 64), templates())).toEqual(expected);
    expect(readXFile(compress(new TextEncoder().encode(text), 'tzip', 100), templates())).toEqual(expected);
});

test('binary templates declared in the file are registered before data objects', () => {
    const bytes = binary();
    const out: number[] = [...bytes.subarray(0, 16)];
    const word = (v: number) => out.push(v & 255, v >> 8 & 255);
    const dword = (v: number) => { word(v & 0xffff); word(v >>> 16); };
    const name = (s: string) => { word(1); dword(s.length); out.push(...new TextEncoder().encode(s)); };
    word(31); name('Extra'); word(10); word(5); out.push(...new Uint8Array(16)); word(41); name('value'); word(20); word(11);
    name('Extra'); word(10); word(3); dword(9); word(11);
    const map = templates();
    const [extra] = readXFile(Uint8Array.from(out), map);
    expect(map.has('extra')).toBe(true);
    expect([...extra.data]).toEqual([9, 0, 0, 0]);
});

test('rejects truncated, mistyped and oversized binary data', () => {
    const good = binary();
    for (const bytes of [good.subarray(0, good.length - 2), good.subarray(0, 40)])
        expect(() => readXFile(bytes, templates())).toThrow();
    const out = [...good.subarray(0, 16)];
    const push = (...v: number[]) => out.push(...v);
    push(1, 0, 6, 0, 0, 0, ...new TextEncoder().encode('Header'), 10, 0, 7, 0, 3, 0, 0, 0, 0, 0, 128, 63, 0, 0, 128, 63, 0, 0, 128, 63, 11, 0);
    expect(() => readXFile(Uint8Array.from(out), templates())).toThrow();
    const bad = compress(good, 'bzip', 64);
    bad[16] = 255; bad[17] = 255; bad[18] = 255; bad[19] = 127;
    expect(() => readXFile(bad, templates())).toThrow();
});

test('binary objects and references keep their GUID and raw string bytes', () => {
    const id = Uint8Array.from({length: 16}, (_, i) => i + 1);
    const out: number[] = [...new TextEncoder().encode('xof 0303bin 0032')];
    const name = (s: string) => out.push(1, 0, s.length, 0, 0, 0, ...new TextEncoder().encode(s));
    name('TextureFilename'); out.push(10, 0, 5, 0, ...id, 2, 0, 2, 0, 0, 0, 0xe4, 0x41, 20, 0, 0, 0, 11, 0);
    name('Frame'); out.push(10, 0, 10, 0, 5, 0, ...id, 11, 0, 11, 0);
    const [texture, frame] = readXFile(Uint8Array.from(out), templates());
    expect(texture.id).toEqual(id);
    expect(texture.strings).toEqual([{offset: 0, value: '\u00e4A', bytes: Uint8Array.of(0xe4, 0x41)}]);
    expect(frame.children).toEqual([{reference: '', id}]);
});

test('rejects broken MSZIP framing and data longer than a declared chunk', () => {
    const file = compress(binary(), 'bzip', 64);
    for (const offset of [16, 20, 22, 24]) {
        const bad = file.slice();
        bad[offset]--;
        expect(() => readXFile(bad, templates())).toThrow();
    }
    expect(() => readXFile(file.subarray(0, file.length - 1), templates())).toThrow();
    const short = file.slice();
    const view = new DataView(short.buffer);
    view.setUint32(16, view.getUint32(16, true) - 1, true);
    short[20]--;
    expect(() => readXFile(short, templates())).toThrow("exceeds declared size");
    const framed = new Uint8Array(file.length + 3);
    framed.set(file, 3);
    expect(readXFile(framed.subarray(3), templates())).toEqual(readXFile(binary(), templates()));
});
