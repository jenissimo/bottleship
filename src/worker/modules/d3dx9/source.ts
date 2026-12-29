/**
 * Where the D3DX functions that take a picture, an effect or a shader find it when the program
 * does not pass the bytes: in a resource of one of its modules, or in a file.
 */

import type { Process } from '../../core/process';
import type { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import type { InterfaceDescriptor, ParameterDescriptor } from '../../api/types';
import { createVTablesFromDescriptor } from '../../api/adapters/module-adapter';
import { type GuestCall, type GuestRoutine, runGuestRoutine } from '../../core/thunking/guest-routine';
import { resolveHleExportAddress } from '../../core/thunking/export-resolver';
import { Marshaler } from '../../core/memory/marshaler';
import { Mem } from '../../core/memory/mem-accessor';
import { findResourceInPE, interpretResourceId, interpretResourceIdW } from '../kernel32/resource';

const S_OK = 0;
const E_FAIL = 0x80004005;

export const RT_BITMAP = 2;
export const RT_RCDATA = 10;

const GENERIC_READ = 0x80000000;
const FILE_SHARE_READ = 1;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x80;

/** Bytes in the memory of the program. */
export interface Source {
    readonly ptr: number;
    readonly length: number;
}

/** A part of a guest routine, which hands `T` to the rest of it. */
export type GuestSteps<T> = Generator<GuestCall, T, number>;

/** A function that takes a string comes twice, for ANSI and for UTF-16. */
export function bothSpellings(name: string, implement: (wide: boolean, name: string) => ThunkImplementation): Record<string, ThunkImplementation> {
    return { [`${name}A`]: implement(false, `${name}A`), [`${name}W`]: implement(true, `${name}W`) };
}

export const readText = (mem: Uint8Array, ptr: number, wide: boolean): string =>
    wide ? Marshaler.readWideString(mem, ptr) : Marshaler.readString(mem, ptr);

/** The resource of the first of `types` that has the name. */
export function findSource(mem: Uint8Array, module: number, name: number, wide: boolean, types: readonly number[]): Source | null {
    if (!name) return null;
    const id = (wide ? interpretResourceIdW : interpretResourceId)(mem, name);
    for (const type of types) {
        const entry = findResourceInPE(mem, module, type, id);
        if (entry) return { ptr: (entry.moduleBase + entry.dataRVA) >>> 0, length: entry.size };
    }
    return null;
}

const param = (name: string): ParameterDescriptor => ({ name, type: 'u32' });

/** It has no IUnknown below it. */
const ID3DXInclude: InterfaceDescriptor = {
    name: 'ID3DXInclude',
    methods: [
        {
            name: 'Open', returnType: 'u32', callingConvention: 'stdcall',
            params: ['this', 'IncludeType', 'pFileName', 'pParentData', 'ppData', 'pBytes'].map(param),
        },
        { name: 'Close', returnType: 'u32', callingConvention: 'stdcall', params: ['this', 'pData'].map(param) },
    ],
};

const isAbsolute = (path: string): boolean => /^([a-z]:|[\\/])/i.test(path);
const folderOf = (path: string): string => path.slice(0, Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1);

export interface SourceFile extends Source {
    /** The ID3DXInclude that finds what the file includes, for a caller that has none of its own. */
    readonly include: number;
}

/** Files of the program, read by calls into kernel32 as D3DX does it. */
export class SourceFiles {
    readonly exports: Record<string, ThunkImplementation> = {
        ID3DXInclude_Open: (ctx, mem, args) => {
            const [self, , pFileName, pParentData, ppData, pBytes] = args.map((a) => a >>> 0) as [number, number, number, number, number, number];
            const folders = this.folders.get(self);
            if (!folders || !pFileName || !ppData || !pBytes) return E_FAIL;
            const name = Marshaler.readString(mem, pFileName);
            const path = isAbsolute(name) ? name : (folders.get(pParentData) ?? folders.get(0)!) + name;
            const read = this.read(path);
            return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
                const file = yield* read;
                if (!file) return E_FAIL;
                folders.set(file.ptr, folderOf(path));
                Mem.writeUint32(ppData, file.ptr);
                Mem.writeUint32(pBytes, file.length);
                return S_OK;
            })(), 24, 'ID3DXInclude::Open');
        },
        ID3DXInclude_Close: (_ctx, _mem, args) => {
            const data = args[1]! >>> 0;
            if (this.folders.get(args[0]! >>> 0)?.delete(data)) this.process.memory.free(data);
            return S_OK;
        },
    };

    /** For each include object the folders of its open files by the address of their text; 0 is the file that it belongs to. */
    private readonly folders = new Map<number, Map<number, string>>();
    private vtable = 0;

    constructor(private readonly process: Process) {}

    /** Null when the file cannot be read. */
    *open(path: string): GuestSteps<SourceFile | null> {
        const file = yield* this.read(path);
        if (!file) return null;
        this.vtable ||= createVTablesFromDescriptor(this.process, { name: 'd3dx9', functions: [], interfaces: [ID3DXInclude] })['ID3DXInclude']?.address ?? 0;
        const include = this.process.memory.alloc(4, 'HEAP', 'rw') >>> 0;
        Mem.writeUint32(include, this.vtable);
        this.folders.set(include, new Map([[0, folderOf(path)]]));
        return { ...file, include };
    }

    close({ ptr, include }: SourceFile): void {
        for (const data of this.folders.get(include)?.keys() ?? []) if (data) this.process.memory.free(data);
        this.folders.delete(include);
        this.process.memory.free(include);
        this.process.memory.free(ptr);
    }

    private *read(path: string): GuestSteps<Source | null> {
        const { memory, dispatcher } = this.process;
        const call = (tag: string, ...args: number[]): GuestCall => ({ fn: resolveHleExportAddress(dispatcher, 'kernel32', tag), args, tag });
        const name = memory.alloc((path.length + 1) * 2, 'HEAP', 'rw') >>> 0;
        for (let i = 0; i <= path.length; i++) Mem.writeUint16(name + i * 2, i < path.length ? path.charCodeAt(i) : 0);
        const file = yield call('CreateFileW', name, GENERIC_READ, FILE_SHARE_READ, 0, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, 0);
        memory.free(name);
        // INVALID_HANDLE_VALUE, or the E_FAIL of a call that could not be made.
        if (file & 0x80000000) return null;
        const length = yield call('GetFileSize', file, 0);
        // The DWORD behind the text takes the number of bytes read.
        const ptr = length & 0x80000000 ? 0 : memory.alloc(length + 4, 'HEAP', 'rw') >>> 0;
        const read = ptr ? yield call('ReadFile', file, ptr, length, ptr + length, 0) : 0;
        yield call('CloseHandle', file);
        if (read === 1) return { ptr, length };
        if (ptr) memory.free(ptr);
        return null;
    }
}
