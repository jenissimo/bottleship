/**
 * D3DXGetShaderInputSemantics and D3DXGetShaderOutputSemantics: what a compiled shader reads and writes,
 * as D3DXSEMANTIC { UINT Usage; UINT UsageIndex; } pairs.
 */

import { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { Mem } from '../../core/memory/mem-accessor';
import { D3D_OK, D3DERR_INVALIDCALL } from '../d3d9/resource-registry';
import { RegType } from '../../backends/webgpu/d3d9/shader/sm-enums';
import { parseShader, type SmProgram, type SmRegister } from '../../backends/webgpu/d3d9/shader/sm-parser';
import { readShaderTokens } from './shaders';

const D3DXERR_INVALIDDATA = 0x88760b59;
const USAGE_POSITION = 0, USAGE_PSIZE = 4, USAGE_TEXCOORD = 5, USAGE_COLOR = 10, USAGE_FOG = 11, USAGE_DEPTH = 12;
/** Pixel and vertex shader version tokens. */
const PIXEL = 0xffff, VERTEX = 0xfffe;

export interface Semantic { usage: number; index: number }

const declared = (program: SmProgram, types: readonly RegType[]): Semantic[] => program.declarations
    .filter((d) => types.includes(d.reg.type))
    .map((d) => ({ usage: d.usage, index: d.usageIndex }));

/** Every register of these types the code names, each type in the given order and by number within it. */
function used(program: SmProgram, types: readonly RegType[], from: 'src' | 'dst' | 'both'): SmRegister[] {
    const found = new Map<number, SmRegister>();
    for (const { dst, src } of program.instructions) {
        const registers = [...(from !== 'src' && dst ? [dst.reg] : []), ...(from !== 'dst' ? src.map((s) => s.reg) : [])];
        for (const reg of registers) if (types.includes(reg.type)) found.set(reg.type * 0x10000 + reg.num, reg);
    }
    return [...found.values()].sort((a, b) => types.indexOf(a.type) - types.indexOf(b.type) || a.num - b.num);
}

/** Before shader model 3 the register file itself says what a pixel shader register carries. */
const pixelInput = (reg: SmRegister): Semantic =>
    ({ usage: reg.type === RegType.INPUT ? USAGE_COLOR : USAGE_TEXCOORD, index: reg.num });

export function inputSemantics(program: SmProgram): Semantic[] {
    if (!program.isPixelShader || program.major >= 3) return declared(program, [RegType.INPUT]);
    const types = [RegType.TEXTURE, RegType.INPUT];
    if (program.major === 1) return used(program, types, 'both').map(pixelInput);
    return program.declarations.map((d) => d.reg).filter((reg) => types.includes(reg.type)).map(pixelInput);
}

export function outputSemantics(program: SmProgram): Semantic[] {
    if (program.isPixelShader) {
        // Shader model 1 has no output registers: r0 is the colour.
        if (program.major === 1) return [{ usage: USAGE_COLOR, index: 0 }];
        return used(program, [RegType.COLOROUT, RegType.DEPTHOUT], 'dst').map((reg) => (
            reg.type === RegType.COLOROUT ? { usage: USAGE_COLOR, index: reg.num } : { usage: USAGE_DEPTH, index: 0 }));
    }
    if (program.major >= 3) return declared(program, [RegType.OUTPUT]);
    return used(program, [RegType.OUTPUT, RegType.ATTROUT, RegType.RASTOUT], 'dst').map((reg) => {
        if (reg.type === RegType.OUTPUT) return { usage: USAGE_TEXCOORD, index: reg.num };
        if (reg.type === RegType.ATTROUT) return { usage: USAGE_COLOR, index: reg.num };
        return { usage: [USAGE_POSITION, USAGE_FOG, USAGE_PSIZE][reg.num] ?? USAGE_POSITION, index: 0 };
    });
}

export function createShaderSemanticsExports(): Record<string, ThunkImplementation> {
    // (pFunction, pSemantics, pCount)
    const query = (list: (program: SmProgram) => Semantic[]): ThunkImplementation => (_ctx, _mem, args) => {
        const pFunction = args[0]! >>> 0, pSemantics = args[1]! >>> 0, pCount = args[2]! >>> 0;
        const version = pFunction ? Mem.readUint32(pFunction) : null;
        if (version === null) return D3DERR_INVALIDCALL;
        if (version >>> 16 !== PIXEL && version >>> 16 !== VERTEX) return D3DXERR_INVALIDDATA;
        const major = version >>> 8 & 0xff;
        let semantics: Semantic[] = [];
        // A version D3D9 does not know is no error; there is just nothing to report about it.
        if (major >= 1 && major <= 3) {
            try {
                semantics = list(parseShader(readShaderTokens(pFunction)));
            } catch {
                return D3DXERR_INVALIDDATA;
            }
        }
        const pairs = Uint32Array.from(semantics.flatMap((s) => [s.usage, s.index]));
        if (pSemantics && Mem.writeBytes(pSemantics, new Uint8Array(pairs.buffer)) !== pairs.byteLength) return D3DERR_INVALIDCALL;
        if (pCount && !Mem.writeUint32(pCount, semantics.length)) return D3DERR_INVALIDCALL;
        return D3D_OK;
    };
    return {
        D3DXGetShaderInputSemantics: query(inputSemantics),
        D3DXGetShaderOutputSemantics: query(outputSemantics),
    };
}
