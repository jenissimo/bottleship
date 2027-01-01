import { expect, test } from 'bun:test';
import { readXText } from '../../src/worker/modules/d3dxof/x-text';
import type { XTemplate } from '../../src/worker/modules/d3dxof/x-templates';
const template = (name:string, members:XTemplate['members']): XTemplate => ({name, members, guid:new Uint8Array(16),children:'open'});
const templates = new Map([
    ['vector',template('Vector',[{name:'x',type:'FLOAT',dimensions:[]},{name:'y',type:'FLOAT',dimensions:[]}])],
    ['mesh',template('Mesh',[{name:'count',type:'DWORD',dimensions:[]},{name:'points',type:'Vector',dimensions:['count']}])],
    ['texture',template('Texture',[{name:'filename',type:'LPSTR',dimensions:[]}])],
]);
const input = (s:string) => new TextEncoder().encode('xof 0302txt 0064\n'+s);

test('packs nested template members in guest layout and preserves child references', () => {
    const [mesh] = readXText(input('Mesh box { 2; 1.5; -2.0;, 3.25; 4.0;; Texture { "tex.bmp"; } { original } }'),templates);
    expect(mesh.name).toBe('box');
    const dv = new DataView(mesh.data.buffer);
    expect([dv.getUint32(0,true),dv.getFloat32(4,true),dv.getFloat32(8,true),dv.getFloat32(12,true),dv.getFloat32(16,true)]).toEqual([2,1.5,-2,3.25,4]);
    expect(mesh.children[0]).toMatchObject({type:'Texture',strings:[{offset:0,value:'tex.bmp'}]});
    expect(mesh.children[1]).toEqual({reference:'original'});
});

test('rejects unknown templates, malformed counts and truncated data', () => {
    for (const s of ['Unknown { }', 'Mesh { 2; 1;2;; }', 'Mesh { -1; }', 'Mesh { 999999999; }'])
        expect(() => readXText(input(s),templates)).toThrow();
});

test('keeps instance GUIDs separate from template GUIDs and resolves GUID references', () => {
    const [mesh] = readXText(input('Mesh box { <3D82AB43-62DA-11CF-AB39-0020AF71E433> 0; { <00000001-0002-0003-0405-060708090a0b> } { original <00000001-0002-0003-0405-060708090a0b> } }'),templates);
    expect(Array.from(mesh.id!)).toEqual([0x43,0xab,0x82,0x3d,0xda,0x62,0xcf,0x11,0xab,0x39,0x00,0x20,0xaf,0x71,0xe4,0x33]);
    expect(Array.from(templates.get('mesh')!.guid)).toEqual(new Array(16).fill(0));
    expect(mesh.children[0]).toEqual({reference:'',id:Uint8Array.from([1,0,0,0,2,0,3,0,4,5,6,7,8,9,10,11])});
    expect(mesh.children[1]).toMatchObject({reference:'original'});
    expect(() => readXText(input('Mesh box { <bad> 0; }'),templates)).toThrow();
});

test('uses inline templates for children and retains their GUID for GetType', () => {
    const local = new Map(templates);
    const [mesh] = readXText(input(`
        template Weight {
            <3D82AB43-62DA-11CF-AB39-0020AF71E433>
            WORD count; // } is not the end
            array FLOAT values[count];
            [...]
        }
        Mesh root { 0; Weight { 1; 0.5; } }
    `), local);
    expect(mesh.children[0]).toMatchObject({type:'Weight', data:Uint8Array.of(1,0,0,0,0,63)});
    expect(local.get('weight')?.guid[0]).toBe(0x43);
    expect(templates.has('weight')).toBe(false);
});

test('rejects broken inline templates and leaves quoted text alone', () => {
    expect(() => readXText(input('template bad { DWORD a; }'),new Map())).toThrow();
    expect(() => readXText(input('template bad {'),new Map())).toThrow();
    expect(readXText(input('Texture { "template { ... }"; }'),templates)[0].strings[0].value).toBe('template { ... }');
});

test('keeps exported root objects with redundant terminator and digit-prefixed labels', () => {
    const [mesh, texture] = readXText(input('Mesh 12_part { 0; } } Texture 77 { "ok"; }'),templates);
    expect(mesh.name).toBe('12_part');
    expect(texture.name).toBe('77');
    expect(() => readXText(input('} Mesh { 0; }'),templates)).toThrow();
    expect(() => readXText(input('Mesh { 0; Texture { "a"; }'),templates)).toThrow();
});

test('keeps the type GUID used to pack each object across template redeclarations', () => {
    const nodes = readXText(input(`
        template Item { <00000001-0002-0003-0405-060708090a0b> WORD v; }
        Item first { 1; }
        template Item { <00000002-0002-0003-0405-060708090a0b> DWORD v; }
        Item second { 2; }
    `), new Map());
    expect(nodes.map(n => [n.data.length, n.typeGuid?.[0]])).toEqual([[2,1],[4,2]]);
});

test('references digit-prefixed labels while preserving numeric members', () => {
    const nodes = readXText(input('Mesh 12_part { 0 } Mesh 77 { 0; } Mesh other { 1; 0.5; 1e2; { 12_part } { 77 } }'), templates);
    expect(nodes[2].children).toEqual([{reference:'12_part'}, {reference:'77'}]);
    expect(new DataView(nodes[2].data.buffer).getFloat32(8, true)).toBe(100);
});
