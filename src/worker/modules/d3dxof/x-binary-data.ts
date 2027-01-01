import { XBinaryFormatError, type XBinaryToken } from './x-binary';
import { readXTemplates, type XTemplate } from './x-templates';
import { packXMembers, type XDataObject } from './x-data';

const isPunct = (token: XBinaryToken | undefined, code: number) => token?.kind === 'punct' && token.code === code;

export function readXBinaryData(tokens: XBinaryToken[], templates: Map<string, XTemplate>): XDataObject[] {
    let pos = 0;
    let index = 0;
    const fail = (): never => { throw new XBinaryFormatError(`invalid binary data near token ${pos}`); };
    const separators = () => { while (isPunct(tokens[pos],19) || isPunct(tokens[pos],20)) pos++; };
    const take = (code: number) => { if (!isPunct(tokens[pos++],code)) fail(); };
    const name = (): string => { const t=tokens[pos++]; return t?.kind === 'name' ? t.value : fail(); };
    const guid = (): Uint8Array | undefined => { const t=tokens[pos]; if (t?.kind !== 'guid') return undefined; pos++; return t.value; };
    const listDone = () => {
        const t=tokens[pos];
        if ((t?.kind === 'integers' || t?.kind === 'floats') && index > 0 && index >= t.value.length) { pos++; index=0; }
    };
    const reader = {
        number: (type: string): number => {
            listDone();
            if (index === 0) separators();
            let t=tokens[pos];
            while ((t?.kind === 'integers' || t?.kind === 'floats') && index >= t.value.length) { t=tokens[++pos]; index=0; }
            if (t?.kind === 'integers' || t?.kind === 'floats') {
                if (t.kind === 'floats' && type !== 'FLOAT' && type !== 'DOUBLE') fail();
                return t.value[index++];
            }
            if (t?.kind === 'integer' && index === 0) { pos++; return t.value; }
            return fail();
        },
        string: () => {
            listDone();
            if (index !== 0) fail();
            separators();
            const t=tokens[pos++];
            return t?.kind === 'string' || t?.kind === 'name' ? {value:t.value,bytes:t.bytes} : fail();
        },
    };
    const template = () => {
        const start = pos;
        while (pos < tokens.length && !isPunct(tokens[pos],11)) pos++;
        if (pos >= tokens.length) fail();
        pos++;
        for (const [key,value] of readXTemplates(tokens.slice(start,pos))) templates.set(key,value);
    };
    const object = (depth: number): XDataObject => {
        if (depth > 256) fail();
        const type = name();
        const schema = templates.get(type.toLowerCase());
        if (!schema) return fail();
        const objectName = tokens[pos]?.kind === 'name' ? name() : null;
        take(10);
        const id = guid() ?? null;
        index = 0;
        const packed = packXMembers(schema, templates, reader);
        listDone();
        if (index !== 0) fail();
        const children: XDataObject['children'] = [];
        for (;;) {
            separators();
            const t = tokens[pos];
            if (!t) fail();
            if (isPunct(t,11)) break;
            if (isPunct(t,10)) {
                pos++;
                const reference = tokens[pos]?.kind === 'name' ? name() : '';
                const refId = guid();
                if (!reference && !refId) fail();
                take(11);
                children.push(refId ? {reference, id: refId} : {reference});
            } else if (t.kind === 'name') children.push(object(depth+1));
            else fail();
        }
        take(11);
        return {type,typeGuid:schema.guid,name:objectName,id,...packed,children};
    };
    const objects: XDataObject[] = [];
    for (;;) {
        separators();
        if (pos >= tokens.length) break;
        if (isPunct(tokens[pos],31)) template();
        else objects.push(object(0));
    }
    return objects;
}
