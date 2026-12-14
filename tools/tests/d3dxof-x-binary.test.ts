import { describe, expect, test } from 'bun:test';
import { readXBinary, XBinaryFormatError } from '../../src/worker/modules/d3dxof/x-binary';

const header = (bits = '0032') => new TextEncoder().encode('xof 0303bin ' + bits);
const record = (...n: number[]) => Uint8Array.from(n);
const join = (...parts: Uint8Array[]) => {
    const result = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { result.set(p, at); at += p.length; }
    return result;
};

describe('binary DirectX .x records', () => {
    test('decodes names, delimiters, and little-endian numeric lists', () => {
        const bytes = join(header(), record(1,0,4,0,0,0,77,101,115,104,10,0,
            6,0,2,0,0,0,1,0,0,0,255,255,255,255,
            7,0,1,0,0,0,0,0,192,63,11,0));
        expect(readXBinary(bytes)).toEqual([
            {kind:'name',value:'Mesh'}, {kind:'punct',code:10},
            {kind:'integers',value:[1, 0xffffffff]}, {kind:'floats',value:[1.5]},
            {kind:'punct',code:11},
        ]);
    });
    test('respects 64-bit floats and both string delimiter encodings', () => {
        const number = new Uint8Array(8); new DataView(number.buffer).setFloat64(0, -0.25, true);
        const bytes = join(header('0064'), record(2,0,1,0,0,0,65,20,0,0,0),
            record(2,0,1,0,0,0,66,19,0), record(7,0,1,0,0,0), number);
        expect(readXBinary(bytes)).toEqual([{kind:'string',value:'A',bytes:Uint8Array.of(65)}, {kind:'punct',code:20},
            {kind:'string',value:'B',bytes:Uint8Array.of(66)}, {kind:'punct',code:19}, {kind:'floats',value:[-0.25]}]);
    });
    test('rejects invalid headers and truncated or oversized records', () => {
        for (const bytes of [record(1), join(header(),record(1,0,255,255,255,255)),
            join(header(),record(6,0,255,255,255,255)), join(header(),record(5,0,1,2)),
            join(header(),record(255,255))])
            expect(() => readXBinary(bytes)).toThrow(XBinaryFormatError);
    });
});

test('parses nested template member schemas and array dimensions', async () => {
    const { readXTemplates } = await import('../../src/worker/modules/d3dxof/x-templates');
    const t = (code:number) => ({kind:'punct' as const, code});
    const n = (value:string) => ({kind:'name' as const, value});
    const i = (value:number) => ({kind:'integer' as const, value});
    const guid = new Uint8Array(16);
    const tokens = [t(31),n('Mesh'),t(10),{kind:'guid' as const,value:guid},
        t(41),n('count'),t(20),t(52),n('Vector'),n('vertices'),t(14),n('count'),t(15),t(20),
        t(52),t(42),n('matrix'),t(14),i(16),t(15),t(20),t(14),t(18),t(18),t(18),t(15),t(11)];
    expect(readXTemplates(tokens).get('mesh')).toEqual({name:'Mesh',guid,members:[
        {name:'count',type:'DWORD',dimensions:[]},
        {name:'vertices',type:'Vector',dimensions:['count']},
        {name:'matrix',type:'FLOAT',dimensions:[16]},
    ],children:'open'});
    expect(() => readXTemplates(tokens.slice(0,-1))).toThrow(XBinaryFormatError);
});
