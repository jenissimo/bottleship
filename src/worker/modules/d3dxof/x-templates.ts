import { XBinaryFormatError, type XBinaryToken } from './x-binary';

export interface XMember { name: string; type: string; dimensions: (string | number)[] }
export interface XTemplate { name: string; guid: Uint8Array; members: XMember[]; children: 'open' | string[] }

const primitive: Record<number, string> = {
    40:'WORD', 41:'DWORD', 42:'FLOAT', 43:'DOUBLE', 44:'CHAR', 45:'UCHAR',
    46:'SWORD', 47:'SDWORD', 48:'VOID', 49:'LPSTR', 50:'UNICODE', 51:'CSTRING',
};

/** Parse template declarations from an already decoded binary token stream. */
export function readXTemplates(tokens: XBinaryToken[]): Map<string, XTemplate> {
    let at = 0;
    const fail = (): never => { throw new XBinaryFormatError(`invalid template near token ${at}`); };
    const punct = (code: number) => {
        const t = tokens[at++];
        if (!t || t.kind !== 'punct' || t.code !== code) fail();
    };
    const name = (): string => {
        const t = tokens[at++];
        return t?.kind === 'name' ? t.value : fail();
    };
    const is = (code: number) => tokens[at]?.kind === 'punct' && (tokens[at] as {code:number}).code === code;
    const result = new Map<string, XTemplate>();
    while (at < tokens.length) {
        punct(31);
        const templateName = name();
        punct(10);
        const g = tokens[at++];
        if (!g || g.kind !== 'guid') throw new XBinaryFormatError('missing template GUID');
        const members: XMember[] = [];
        let children: 'open' | string[] = [];
        while (!is(11)) {
            if (at >= tokens.length) fail();
            if (is(14)) {
                punct(14);
                if (is(18)) { punct(18); punct(18); punct(18); children = 'open'; }
                else {
                    const names: string[] = [];
                    while (!is(15)) {
                        if (at >= tokens.length) fail();
                        names.push(name());
                        if (is(19)) punct(19); else if (!is(15)) fail();
                    }
                    children = names;
                }
                punct(15);
                continue;
            }
            const array = is(52);
            if (array) punct(52);
            const typeToken = tokens[at++];
            const type = typeToken?.kind === 'name' ? typeToken.value
                : typeToken?.kind === 'punct' ? primitive[typeToken.code] : undefined;
            if (!type) throw new XBinaryFormatError('invalid member type');
            const memberName = name();
            const dimensions: (string | number)[] = [];
            while (is(14)) {
                punct(14);
                const d = tokens[at++];
                if (!d || (d.kind !== 'name' && d.kind !== 'integer')) throw new XBinaryFormatError('invalid array dimension');
                dimensions.push(d.value);
                punct(15);
            }
            if (array !== (dimensions.length > 0)) fail();
            punct(20);
            members.push({name: memberName, type, dimensions});
        }
        punct(11);
        const key = templateName.toLowerCase();
        if (result.has(key)) fail();
        result.set(key, { name: templateName, guid: g.value, members, children });
    }
    return result;
}
