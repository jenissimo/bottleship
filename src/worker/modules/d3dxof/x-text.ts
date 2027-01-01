import { XBinaryFormatError } from './x-binary';
import { readXTemplates, type XTemplate } from './x-templates';
import { tokenizeTemplates } from './x-template-text';
import { packXMembers, type XDataObject } from './x-data';

export type { XDataObject } from './x-data';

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

type Token = { kind: 'word' | 'number' | 'string' | 'punct' | 'guid' | 'template'; value: string; schema?: XTemplate; bytes?: Uint8Array };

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
        const label = /^\d[\w.\-]*/.exec(tail);
        if (label && label[0].length > (number?.[0].length ?? 0)) {
            tokens.push({kind:'word',value:label[0]}); at += label[0].length; continue;
        }
        if (number) { tokens.push({kind:'number',value:number[0]}); at += number[0].length; continue; }
        const word = /^[A-Za-z_][A-Za-z_0-9.\-]*/.exec(tail);
        if (word && word[0].toLowerCase() === 'template') {
            const declaration = tokenizeTemplates(source, at, true);
            const [schema] = readXTemplates(declaration.tokens).values();
            tokens.push({kind:'template', value:'template', schema});
            at = declaration.end;
            continue;
        }
        if (word) { tokens.push({kind:'word',value:word[0]}); at += word[0].length; continue; }
        throw new XBinaryFormatError(`invalid text character at ${at}`);
    }
    let pos = 0;
    const fail = (): never => { throw new XBinaryFormatError(`invalid text data near token ${pos}`); };
    const take = (value: string) => { if (tokens[pos++]?.value !== value) fail(); };
    const separators = () => { while (tokens[pos]?.value === ',' || tokens[pos]?.value === ';') pos++; };
    const word = () => { const t=tokens[pos++]; return t?.kind === 'word' ? t.value : fail(); };
    const label = () => {
        const token = tokens[pos];
        if (token?.kind === 'word' || (token?.kind === 'number' && /^\d[\w.\-]*$/.test(token.value))) {
            pos++;
            return token.value;
        }
        return null;
    };
    const objects: XDataObject[] = [];
    const reader = {
        number: (type: string) => {
            separators();
            const t=tokens[pos++]; if (!t || t.kind !== 'number') fail();
            const value=Number(t.value); if (!Number.isFinite(value)) fail();
            if (type !== 'FLOAT' && type !== 'DOUBLE' && !Number.isInteger(value)) fail();
            return value;
        },
        string: () => {
            separators();
            const t=tokens[pos++]; return t?.kind === 'string' ? {value:t.value,bytes:t.bytes} : fail();
        },
    };
    const object = (depth: number): XDataObject => {
        if (depth > 256) fail();
        const type = word();
        const schema = templates.get(type.toLowerCase());
        if (!schema) return fail();
        const name = label();
        take('{');
        let id: Uint8Array | null = null;
        if (tokens[pos]?.kind === 'guid') id = guidBytes(tokens[pos++].value);
        const packed = packXMembers(schema, templates, reader);
        separators();
        const children: XDataObject['children'] = [];
        while (tokens[pos]?.value !== '}') {
            if (pos >= tokens.length) fail();
            if (tokens[pos].value === '{') {
                pos++;
                const reference = label() ?? '';
                const refId = tokens[pos]?.kind === 'guid' ? guidBytes(tokens[pos++].value) : undefined;
                if (!reference && !refId) fail();
                take('}');
                children.push(refId ? {reference, id: refId} : {reference});
            } else children.push(object(depth+1));
            separators();
        }
        take('}');
        return {type,typeGuid:schema.guid,name,id,...packed,children};
    };
    while (pos < tokens.length) {
        separators();
        if (pos === tokens.length) break;
        const schema = tokens[pos].schema;
        if (schema) {
            templates.set(schema.name.toLowerCase(), schema);
            pos++;
        } else {
            objects.push(object(0));
            if (tokens[pos]?.value === '}') pos++;
        }
    }
    return objects;
}
