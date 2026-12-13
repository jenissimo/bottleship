import { XBinaryFormatError } from './x-binary';
import type { XTemplate, XMember } from './x-templates';

export interface XDataObject {
    type: string;
    name: string | null;
    data: Uint8Array;
    id: Uint8Array | null;
    strings: { offset: number; value: string; bytes?: Uint8Array }[];
    members: { name: string; offset: number; size: number }[];
    children: (XDataObject | { reference: string; id?: Uint8Array })[];
}

export function xGuidKey(id: Uint8Array): string {
    return Array.from(id, b => b.toString(16).padStart(2, '0')).join('');
}

function guidBytes(text: string): Uint8Array {
    const hex = text.replace(/-/g, '');
    const raw = Uint8Array.from(hex.match(/../g)!, h => parseInt(h, 16));
    const out = new Uint8Array(16);
    out.set([raw[3], raw[2], raw[1], raw[0], raw[5], raw[4], raw[7], raw[6]], 0);
    out.set(raw.subarray(8), 8);
    return out;
}

type Token = { kind: 'word' | 'number' | 'string' | 'punct' | 'guid'; value: string; bytes?: Uint8Array };

export function readXText(bytes: Uint8Array, templates: Map<string, XTemplate>): XDataObject[] {
    const source = new TextDecoder('windows-1252').decode(Uint8Array.from(bytes));
    if (!/^xof \d{4}txt (0032|0064)/.test(source.slice(0,16)))
        throw new XBinaryFormatError('not an uncompressed text x file');
    const tokens: Token[] = [];
    let at = 16;
    while (at < source.length) {
        const tail = source.slice(at);
        const skip = /^(?:\s+|\/\/[^\r\n]*|#[^\r\n]*)/.exec(tail);
        if (skip) { at += skip[0].length; continue; }
        const c = source[at];
        if ('{}[],;'.includes(c)) { tokens.push({kind:'punct',value:c}); at++; continue; }
        if (c === '<') {
            const guid = /^<([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})>/.exec(tail);
            if (!guid) throw new XBinaryFormatError(`invalid GUID at ${at}`);
            tokens.push({kind:'guid',value:guid[1]}); at += guid[0].length; continue;
        }
        if (c === '"') {
            let end = at + 1;
            while (end < source.length && source[end] !== '"') end++;
            if (end === source.length) throw new XBinaryFormatError('unterminated string');
            tokens.push({kind:'string',value:source.slice(at+1,end),bytes:Uint8Array.from(bytes.subarray(at+1,end))}); at = end+1; continue;
        }
        const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(tail);
        if (number) { tokens.push({kind:'number',value:number[0]}); at += number[0].length; continue; }
        const word = /^[A-Za-z_][A-Za-z_0-9.\-]*/.exec(tail);
        if (word) { tokens.push({kind:'word',value:word[0]}); at += word[0].length; continue; }
        throw new XBinaryFormatError(`invalid text character at ${at}`);
    }
    let pos = 0;
    const fail = (): never => { throw new XBinaryFormatError(`invalid text data near token ${pos}`); };
    const take = (value: string) => { if (tokens[pos++]?.value !== value) fail(); };
    const separators = () => { while (tokens[pos]?.value === ',' || tokens[pos]?.value === ';') pos++; };
    const word = () => { const t=tokens[pos++]; return t?.kind === 'word' ? t.value : fail(); };
    const objects: XDataObject[] = [];
    const object = (depth: number): XDataObject => {
        if (depth > 256) fail();
        const type = word();
        const schema = templates.get(type.toLowerCase());
        if (!schema) return fail();
        const name = tokens[pos]?.kind === 'word' ? word() : null;
        take('{');
        let id: Uint8Array | null = null;
        if (tokens[pos]?.kind === 'guid') id = guidBytes(tokens[pos++].value);
        const values: number[] = [];
        const strings: {offset:number;value:string;bytes?:Uint8Array}[] = [];
        const memberRanges: XDataObject['members'] = [];
        const write = (value: number, size: number, float = false) => {
            const b = new Uint8Array(size); const v = new DataView(b.buffer);
            if (float) { if (size === 4) v.setFloat32(0,value,true); else v.setFloat64(0,value,true); }
            else if (size === 1) v.setUint8(0,value); else if (size === 2) v.setUint16(0,value,true); else v.setUint32(0,value,true);
            values.push(...b);
        };
        const fields = (members: XMember[], level: number) => {
            if (level > 64) fail();
            const scope = new Map<string,number>();
            for (const member of members) {
                const start = values.length;
                let count = 1;
                for (const d of member.dimensions) {
                    const size = typeof d === 'number' ? d : scope.get(d.toLowerCase());
                    if (size === undefined || !Number.isSafeInteger(size) || size < 0 || size > 1_000_000) throw new XBinaryFormatError('invalid array size');
                    count *= size;
                    if (count > 1_000_000) fail();
                }
                for (let i=0;i<count;i++) {
                    separators();
                    const type = member.type.toUpperCase();
                    if (type === 'LPSTR' || type === 'CSTRING') {
                        const t=tokens[pos++]; if (!t || t.kind !== 'string') fail();
                        strings.push({offset:values.length,value:t.value,bytes:t.bytes}); write(0,4);
                    } else if (['WORD','DWORD','SWORD','SDWORD','CHAR','UCHAR','FLOAT','DOUBLE'].includes(type)) {
                        const t=tokens[pos++]; if (!t || t.kind !== 'number') fail();
                        const value=Number(t.value); if (!Number.isFinite(value)) fail();
                        if (type !== 'FLOAT' && type !== 'DOUBLE' && !Number.isInteger(value)) fail();
                        const size = type === 'DOUBLE' ? 8 : type === 'WORD' || type === 'SWORD' ? 2 : type === 'CHAR' || type === 'UCHAR' ? 1 : 4;
                        write(value,size,type === 'FLOAT' || type === 'DOUBLE');
                        if (i===0 && member.dimensions.length===0) scope.set(member.name.toLowerCase(),value);
                    } else {
                        const nested = templates.get(member.type.toLowerCase());
                        if (!nested) throw new XBinaryFormatError('unknown nested template');
                        fields(nested.members,level+1);
                    }
                }
                if (level === 0) memberRanges.push({name:member.name,offset:start,size:values.length-start});
            }
        };
        fields(schema.members,0);
        separators();
        const children: XDataObject['children'] = [];
        while (tokens[pos]?.value !== '}') {
            if (pos >= tokens.length) fail();
            if (tokens[pos].value === '{') {
                pos++;
                const reference = tokens[pos]?.kind === 'word' ? word() : '';
                const refId = tokens[pos]?.kind === 'guid' ? guidBytes(tokens[pos++].value) : undefined;
                if (!reference && !refId) fail();
                take('}');
                children.push(refId ? {reference, id: refId} : {reference});
            } else children.push(object(depth+1));
            separators();
        }
        take('}');
        return {type,name,id,data:Uint8Array.from(values),strings,members:memberRanges,children};
    };
    while (pos < tokens.length) { separators(); if (pos < tokens.length) objects.push(object(0)); }
    return objects;
}
