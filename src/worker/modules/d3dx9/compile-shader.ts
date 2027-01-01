/**
 * D3DXCompileShader and the shader-profile queries.
 *
 * d3dx9_42/43 contain no HLSL compiler: they load d3dcompiler_4x.dll — which the DirectX
 * runtime installs into System32, not the game — forward to D3DCompile, and build the
 * constant table from the bytecode it returns. We do the same, with the real compiler
 * running as guest code, so a shader compiled at run time is the bytecode it was on Windows.
 */

import { Process } from '../../core/process';
import { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { type GuestRoutine, runGuestRoutine } from '../../core/thunking/guest-routine';
import { resolveHleExportAddress } from '../../core/thunking/export-resolver';
import { Mem } from '../../core/memory/mem-accessor';
import { Logger, LogCategory } from '../../core/logger';
import { createD3DXTextBuffer } from './buffer';
import { getShaderConstantTable } from './shaders';
import { bothSpellings, findSource, type GuestSteps, readText, RT_RCDATA, type Source, SourceFiles } from './source';

const S_OK = 0;
const E_FAIL = 0x80004005;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DXERR_INVALIDDATA = 0x88760b59;

/** The compiler d3dx9_43 binds to (d3dx9_42 used d3dcompiler_42). */
export const D3DX_COMPILER_DLL = 'd3dcompiler_43.dll';

/** Asks d3dx9_43 for the d3dx9_31 compiler, which the DirectX runtime ships separately. The
 *  remaining D3DXSHADER bits are D3DCOMPILE bits of the same value. */
const D3DXSHADER_USE_LEGACY_D3DX9_31_DLL = 1 << 16;

const D3DCAPS9_SIZE = 304;
const CAPS_VERTEX_SHADER_VERSION = 196;
const CAPS_PIXEL_SHADER_VERSION = 204;
const CAPS_VS20_CAPS = 248;      // D3DVSHADERCAPS2_0 { Caps, DynamicFlowControlDepth, NumTemps, StaticFlowControlDepth }
const CAPS_PS20_CAPS = 264;      // D3DPSHADERCAPS2_0 { Caps, DynamicFlowControlDepth, NumTemps, … }
const D3DVS20CAPS_PREDICATION = 1;
const D3DPS20CAPS_ARBITRARYSWIZZLE = 1;
const D3DPS20CAPS_GRADIENTINSTRUCTIONS = 2;
const D3DPS20CAPS_PREDICATION = 4;
const D3DPS20CAPS_NODEPENDENTREADLIMIT = 8;
const D3DPS20CAPS_NOTEXINSTRUCTIONLIMIT = 16;
const PS_2_A_CAPS = D3DPS20CAPS_ARBITRARYSWIZZLE | D3DPS20CAPS_GRADIENTINSTRUCTIONS | D3DPS20CAPS_PREDICATION
    | D3DPS20CAPS_NODEPENDENTREADLIMIT | D3DPS20CAPS_NOTEXINSTRUCTIONLIMIT;

/** IDirect3DDevice9::GetDeviceCaps; ID3DBlob/ID3DXBuffer::Release, ::GetBufferPointer and ::GetBufferSize. */
const VTBL_GET_DEVICE_CAPS = 7;
const VTBL_RELEASE = 2;
const VTBL_GET_BUFFER_POINTER = 3;
const VTBL_GET_BUFFER_SIZE = 4;

interface CompilerBinding {
    /** D3DCompile, once resolved; the module stays loaded, as d3dx9 keeps it. */
    d3dCompile: number;
    d3dAssemble?: number;
    module?: number;
    /** The DLL was looked for and is not there — say so once, not per shader. */
    missing: boolean;
}

const binding: CompilerBinding = { d3dCompile: 0, missing: false };
const profileStrings = new Map<string, number>();
let warnedLegacy = false;

export function resetCompileShaderState(): void {
    binding.d3dCompile = 0;
    delete binding.d3dAssemble;
    delete binding.module;
    binding.missing = false;
    profileStrings.clear();
    warnedLegacy = false;
}

const failed = (hr: number): boolean => (hr & 0x80000000) !== 0;

function vtableSlot(obj: number, slot: number): number {
    const vtbl = Mem.readUint32(obj) ?? 0;
    return vtbl ? (Mem.readUint32(vtbl + slot * 4) ?? 0) : 0;
}

function writeAscii(ptr: number, text: string): void {
    const bytes = new Uint8Array(text.length + 1);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xFF;
    Mem.writeBytes(ptr, bytes);
}

/** shader.c D3DXGetVertexShaderProfile: the profile name is a function of the caps alone. */
export function vertexShaderProfile(caps: DataView): string | null {
    const version = caps.getUint32(CAPS_VERTEX_SHADER_VERSION, true);
    switch (version & 0xffff) {
        case 0x0101: return 'vs_1_1';
        case 0x0200: {
            const flags = caps.getUint32(CAPS_VS20_CAPS, true);
            const dynamicDepth = caps.getInt32(CAPS_VS20_CAPS + 4, true);
            const temps = caps.getInt32(CAPS_VS20_CAPS + 8, true);
            return temps >= 13 && dynamicDepth === 24 && (flags & D3DVS20CAPS_PREDICATION) ? 'vs_2_a' : 'vs_2_0';
        }
        case 0x0300: return 'vs_3_0';
        default: return null;
    }
}

/** shader.c D3DXGetPixelShaderProfile: ps_2_a needs 22 temps and the full 2_a cap set, ps_2_b
 *  32 temps and an unlimited texture-instruction count; the slot count and flow-control depth
 *  are not consulted. */
export function pixelShaderProfile(caps: DataView): string | null {
    const version = caps.getUint32(CAPS_PIXEL_SHADER_VERSION, true) & 0xffff;
    if (version >= 0x0101 && version <= 0x0104) return `ps_1_${version & 0xff}`;
    if (version === 0x0200) {
        const flags = caps.getUint32(CAPS_PS20_CAPS, true);
        const temps = caps.getInt32(CAPS_PS20_CAPS + 8, true);
        if (temps >= 22 && (flags & PS_2_A_CAPS) === PS_2_A_CAPS) return 'ps_2_a';
        if (temps >= 32 && (flags & D3DPS20CAPS_NOTEXINSTRUCTIONLIMIT)) return 'ps_2_b';
        return 'ps_2_0';
    }
    if (version === 0x0300) return 'ps_3_0';
    return null;
}

/** What D3DCompile takes. The macros and ID3DXInclude have the layouts that D3DX has. */
interface HlslRequest {
    source: Source;
    defines: number;
    include: number;
    /** The function to start from, 0 for an effect. */
    entry: number;
    /** A string of the program, or the name. */
    profile: number | string;
    flags: number;
}

/** The blobs that the compiler has made, 0 for none. ID3DBlob is ID3DXBuffer's vtable. */
interface HlslResult {
    hr: number;
    code: number;
    errors: number;
}

/** LoadLibrary + GetProcAddress, as guest calls, so the loader and search order are Windows'. */
function* bindCompiler(process: Process, scratch: number, entry = 'D3DCompile'): GuestSteps<number> {
    const key = entry === 'D3DCompile' ? 'd3dCompile' : 'd3dAssemble';
    const cached = binding[key];
    if (cached) return cached;
    if (binding.missing) return 0;
    const dispatcher = process.dispatcher;
    if (!binding.module) {
        const loadLibrary = resolveHleExportAddress(dispatcher, 'kernel32', 'LoadLibraryA');
        writeAscii(scratch, D3DX_COMPILER_DLL);
        const module = yield { fn: loadLibrary, args: [scratch], tag: 'LoadLibraryA' };
        if (!module) {
            binding.missing = true;
            Logger.error(LogCategory.D3D9, `d3dx9: ${D3DX_COMPILER_DLL} could not be loaded`);
            return 0;
        }
        binding.module = module >>> 0;
    }
    const getProcAddress = resolveHleExportAddress(dispatcher, 'kernel32', 'GetProcAddress');
    writeAscii(scratch, entry);
    const address = yield { fn: getProcAddress, args: [binding.module, scratch], tag: 'GetProcAddress' };
    binding[key] = address >>> 0;
    return binding[key];
}

export function* assembleWithMacros(process: Process, source: Source, defines: number, include: number, flags: number,
    shader: number, errors: number): GuestSteps<number | null> {
    const scratch = process.memory.alloc(72, 'HEAP', 'rw') >>> 0;
    if (!scratch) return 0x8007000e;
    try {
        const fn = yield* bindCompiler(process, scratch + 8, 'D3DAssemble');
        if (!fn) return null;
        Mem.writeUint32(scratch, 0);
        Mem.writeUint32(scratch + 4, 0);
        const hr = (yield {
            fn, tag: 'D3DAssemble',
            args: [source.ptr, source.length, 0, defines, include, flags, scratch, scratch + 4],
        }) >>> 0;
        const code = Mem.readUint32(scratch) ?? 0;
        yield* handOver(Mem.readUint32(scratch + 4) ?? 0, errors);
        if (failed(hr) || !code) {
            yield* releaseBlob(code);
            return hr === E_FAIL || !failed(hr) ? D3DXERR_INVALIDDATA : hr;
        }
        yield* handOver(code, shader);
        return hr;
    } finally {
        process.memory.free(scratch);
    }
}

/** Null when there is no compiler. */
export function* compileHlsl(process: Process, { source, defines, include, entry, profile, flags }: HlslRequest): GuestSteps<HlslResult | null> {
    if ((flags & D3DXSHADER_USE_LEGACY_D3DX9_31_DLL) && !warnedLegacy) {
        warnedLegacy = true;
        Logger.warn(LogCategory.D3D9,
            `d3dx9: D3DXSHADER_USE_LEGACY_D3DX9_31_DLL requested; compiling with ${D3DX_COMPILER_DLL} instead`);
    }
    // codeOut, errorOut, the profile, then the two names bindCompiler writes.
    const scratch = process.memory.alloc(8 + 16 + 64, 'HEAP', 'rw') >>> 0;
    if (!scratch) return { hr: E_FAIL, code: 0, errors: 0 };
    const codeOut = scratch, errorOut = scratch + 4, profileName = scratch + 8;
    try {
        const d3dCompile = yield* bindCompiler(process, scratch + 24);
        if (!d3dCompile) return null;
        Mem.writeUint32(codeOut, 0);
        Mem.writeUint32(errorOut, 0);
        if (typeof profile === 'string') writeAscii(profileName, profile);
        const hr = yield {
            fn: d3dCompile,
            args: [source.ptr, source.length, 0, defines, include, entry, typeof profile === 'string' ? profileName : profile,
                flags & ~D3DXSHADER_USE_LEGACY_D3DX9_31_DLL, 0, codeOut, errorOut],
            tag: 'D3DCompile',
        };
        return { hr, code: Mem.readUint32(codeOut) ?? 0, errors: Mem.readUint32(errorOut) ?? 0 };
    } finally {
        process.memory.free(scratch);
    }
}

export function* releaseBlob(blob: number): GuestSteps<void> {
    if (blob) yield { fn: vtableSlot(blob, VTBL_RELEASE), args: [blob], tag: 'ID3DBlob::Release' };
}

/** Gives the blob to the program if it has asked for it. */
export function* handOver(blob: number, out: number): GuestSteps<void> {
    if (out) Mem.writeUint32(out, blob);
    else yield* releaseBlob(blob);
}

export const blobPointer = function* (blob: number): GuestSteps<number> {
    return (yield { fn: vtableSlot(blob, VTBL_GET_BUFFER_POINTER), args: [blob], tag: 'ID3DBlob::GetBufferPointer' }) >>> 0;
};

export const blobSize = function* (blob: number): GuestSteps<number> {
    return (yield { fn: vtableSlot(blob, VTBL_GET_BUFFER_SIZE), args: [blob], tag: 'ID3DBlob::GetBufferSize' }) >>> 0;
};

export function createCompileShaderExports(process: Process, files = new SourceFiles(process)): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    /** The profile names are static strings inside d3dx9; one guest copy per name. */
    const profileString = (name: string | null): number => {
        if (!name) return 0;
        let ptr = profileStrings.get(name);
        if (ptr === undefined) {
            ptr = process.memory.alloc(name.length + 1, 'HEAP', 'rw') >>> 0;
            if (!ptr) return 0;
            writeAscii(ptr, name);
            profileStrings.set(name, ptr);
        }
        return ptr;
    };

    const profileQuery = (tag: string, pick: (caps: DataView) => string | null): ThunkImplementation =>
        (ctx, mem, args) => {
            const device = args[0] >>> 0;
            if (!device) return 0;
            const caps = process.memory.alloc(D3DCAPS9_SIZE, 'HEAP', 'rw') >>> 0;
            if (!caps) return 0;
            return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
                try {
                    const hr = yield { fn: vtableSlot(device, VTBL_GET_DEVICE_CAPS), args: [device, caps], tag: `${tag}:GetDeviceCaps` };
                    if (failed(hr)) return 0;
                    const bytes = Mem.readBytes(caps, D3DCAPS9_SIZE);
                    if (!bytes) return 0;
                    return profileString(pick(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
                } finally {
                    process.memory.free(caps);
                }
            })(), 4, tag);
        };

    exports['D3DXGetVertexShaderProfile'] = profileQuery('D3DXGetVertexShaderProfile', vertexShaderProfile);
    exports['D3DXGetPixelShaderProfile'] = profileQuery('D3DXGetPixelShaderProfile', pixelShaderProfile);

    /** `args` from pDefines on. */
    function* compile(source: Source, include: number, args: readonly number[]): GuestRoutine {
        const [pDefines, pInclude, pFunctionName, pProfile, flags, ppShader, ppErrorMsgs, ppConstantTable] =
            args.map((a) => a >>> 0) as [number, number, number, number, number, number, number, number];
        for (const out of [ppShader, ppErrorMsgs, ppConstantTable]) if (out) Mem.writeUint32(out, 0);

        const result = yield* compileHlsl(process, {
            source, defines: pDefines, include: pInclude || include, entry: pFunctionName, profile: pProfile, flags,
        });
        if (!result) {
            if (ppErrorMsgs) {
                const msg = createD3DXTextBuffer(process, `${D3DX_COMPILER_DLL} is not installed`);
                if (msg) Mem.writeUint32(ppErrorMsgs, msg);
            }
            return E_FAIL;
        }
        const { hr, code, errors } = result;
        yield* handOver(errors, ppErrorMsgs);
        const tableHr = !failed(hr) && code && ppConstantTable
            ? getShaderConstantTable(process, yield* blobPointer(code), ppConstantTable) : S_OK;
        if (failed(hr) || failed(tableHr)) {
            yield* releaseBlob(code);
            return failed(hr) ? hr : tableHr;
        }
        yield* handOver(code, ppShader);
        return hr;
    }

    // HRESULT D3DXCompileShader(LPCSTR pSrcData, UINT SrcDataLen, CONST D3DXMACRO *pDefines,
    //     LPD3DXINCLUDE pInclude, LPCSTR pFunctionName, LPCSTR pProfile, DWORD Flags,
    //     LPD3DXBUFFER *ppShader, LPD3DXBUFFER *ppErrorMsgs, LPD3DXCONSTANTTABLE *ppConstantTable)
    exports['D3DXCompileShader'] = (ctx, mem, args) => {
        const ptr = args[0]! >>> 0;
        if (!ptr) {
            for (const out of args.slice(7, 10)) if (out) Mem.writeUint32(out >>> 0, 0);
            return D3DERR_INVALIDCALL;
        }
        return runGuestRoutine(ctx, mem, compile({ ptr, length: args[1]! >>> 0 }, 0, args.slice(2)), 40, 'D3DXCompileShader');
    };

    // (hSrcModule, pSrcResource, pDefines, ...)
    Object.assign(exports, bothSpellings('D3DXCompileShaderFromResource', (wide, name) => (ctx, mem, args) => {
        const source = findSource(mem, args[0]! >>> 0, args[1]! >>> 0, wide, [RT_RCDATA]);
        return source ? runGuestRoutine(ctx, mem, compile(source, 0, args.slice(2)), 40, name) : D3DXERR_INVALIDDATA;
    }));

    // (pSrcFile, pDefines, ...)
    Object.assign(exports, bothSpellings('D3DXCompileShaderFromFile', (wide, name) => (ctx, mem, args) => {
        if (!args[0]) return D3DERR_INVALIDCALL;
        const path = readText(mem, args[0] >>> 0, wide), rest = args.slice(1);
        return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
            const file = yield* files.open(path);
            if (!file) return E_FAIL;
            try {
                return yield* compile(file, file.include, rest);
            } finally {
                files.close(file);
            }
        })(), 36, name);
    }));

    return exports;
}
