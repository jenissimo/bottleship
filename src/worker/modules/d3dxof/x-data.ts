import { XBinaryFormatError } from './x-binary';
import type { XTemplate, XMember } from './x-templates';

export interface XDataObject {
    type: string;
    typeGuid?: Uint8Array;
    name: string | null;
    data: Uint8Array;
    id: Uint8Array | null;
    strings: { offset: number; value: string; bytes?: Uint8Array }[];
    members: { name: string; offset: number; size: number }[];
    children: (XDataObject | { reference: string; id?: Uint8Array })[];
}

export interface XValueSource {
    number(type: string): number;
    string(): { value: string; bytes?: Uint8Array };
}

const scalarTypes = ['WORD','DWORD','SWORD','SDWORD','CHAR','UCHAR','FLOAT','DOUBLE'];

export function packXMembers(schema: XTemplate, templates: Map<string, XTemplate>, source: XValueSource):
    Pick<XDataObject, 'data' | 'strings' | 'members'> {
    const values: number[] = [];
    const strings: XDataObject['strings'] = [];
    const memberRanges: XDataObject['members'] = [];
    const write = (value: number, size: number, float = false) => {
        const b = new Uint8Array(size); const v = new DataView(b.buffer);
        if (float) { if (size === 4) v.setFloat32(0,value,true); else v.setFloat64(0,value,true); }
        else if (size === 1) v.setUint8(0,value); else if (size === 2) v.setUint16(0,value,true); else v.setUint32(0,value,true);
        values.push(...b);
    };
    const fields = (members: XMember[], level: number) => {
        if (level > 64) throw new XBinaryFormatError('template nesting too deep');
        const scope = new Map<string,number>();
        for (const member of members) {
            const start = values.length;
            let count = 1;
            for (const d of member.dimensions) {
                const size = typeof d === 'number' ? d : scope.get(d.toLowerCase());
                if (size === undefined || !Number.isSafeInteger(size) || size < 0 || size > 1_000_000) throw new XBinaryFormatError('invalid array size');
                count *= size;
                if (count > 1_000_000) throw new XBinaryFormatError('array too large');
            }
            const type = member.type.toUpperCase();
            for (let i=0;i<count;i++) {
                if (type === 'LPSTR' || type === 'CSTRING') {
                    strings.push({offset:values.length,...source.string()}); write(0,4);
                } else if (scalarTypes.includes(type)) {
                    const value = source.number(type);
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
    return {data:Uint8Array.from(values),strings,members:memberRanges};
}
