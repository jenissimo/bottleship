/**
 * The recursive AABB tree builder of a statically linked OPCODE, answered in Wasm
 * (tools/build-wwt-hypercall/opcode_tree.rs). Experimental, OFF by default.
 *
 * AABBTreeNode::_BuildHierarchy(AABBTreeBuilder*) builds the tree below one node. With the box builder
 * its work is short x87 loops behind virtual calls: the bounds of the boxes, the variance of their
 * centres, and the partition at the middle of one axis.
 *
 * DETECTION compares every routine that takes part, whole, with only the fields that hold an address
 * left out: _BuildHierarchy, Subdivide and Split, the builder's five virtual functions, and AABB::Add.
 * All of them have to name the same constant. One revision of the library is known here; another one
 * does not match and is left alone.
 *
 * EACH CALL is checked before anything is written: the builder's virtual functions are the matched ones,
 * its settings are those the kernel implements, the constant is 0.5, the x87 stack is empty and the x87
 * rounds to nearest with 53 bits, every coordinate is zero or an ordinary number, and the ranges do not
 * overlap. If not, the filter runs the original, whose recursive calls come through the filter again.
 *
 * The function has no result. What differs afterwards is what its convention leaves open: EAX, ECX, EDX,
 * the flags, the x87 condition and exception flags, and the stack below the call.
 *
 * Opt in with `setWorkerFlag('__opcodeHle', true)` before the image loads. Without it, and with savestates
 * enabled, the program is not touched.
 */

import { savestatesEnabled } from '../../../../savestate/participant';
import { hypercallDataManager } from '../../../cpu/hypercall-data';
import { HANDLER_OPCODE_TREE } from '../../../cpu/inner-loop-handler-ids';
import { writeGuestCode } from '../../../memory/guest-code';
import { Mem } from '../../../memory/mem-accessor';
import type { EntryFilterInfo, HookedFunctionMatch, LibDescriptor, ResolverModuleView } from '../../types';
import { findTreeBuilder } from './detect';

const NAME = '_BuildHierarchy';
const IMAGE_SCN_MEM_EXECUTE = 0x20000000;

/** inc dword [counter] / sub esp,18h / push ebx / push esi / push edi / mov edi,[esp+28h] */
const PROLOGUE = Uint8Array.of(0xff, 0x05, 0, 0, 0, 0, 0x83, 0xec, 0x18, 0x53, 0x56, 0x57, 0x8b, 0x7c, 0x24, 0x28);
const PROLOGUE_MASK = 'xx????xxxxxxxxxx';

const optedIn = (): boolean => (globalThis as { __opcodeHle?: boolean }).__opcodeHle === true;

function resolve({ module }: ResolverModuleView): HookedFunctionMatch[] {
    if (!optedIn() || !hypercallDataManager.hasNativeHandler(HANDLER_OPCODE_TREE)) return [];
    // As for zlib-inflate: a module that is patched here cannot always be saved.
    if (savestatesEnabled()) return [];
    for (const section of module.sections ?? []) {
        if ((section.characteristics & IMAGE_SCN_MEM_EXECUTE) === 0) continue;
        const base = module.baseAddress + section.virtualAddress;
        const code = Mem.readBytes(base, section.virtualSize);
        const found = code && findTreeBuilder(code, base);
        if (!found) continue;
        return [{ name: NAME, address: found.entry, entryFilter: info => writeFilter(info, found.sites) }];
    }
    return [];
}

/**
 *   push   table
 *   sub    esp, 4
 *   fnstcw [esp]
 *   push   dword [esp+0Ch]     ; builder
 *   push   ecx                 ; this
 *   call   stub                ; 1: done, 0: the original has to run
 *   pop    ecx
 *   add    esp, 0Ch
 *   test   eax, eax
 *   jz     trampoline
 *   ret    4
 * table:
 */
export function assembleFilter(at: number, stub: number, trampoline: number, table: readonly number[]): Uint8Array {
    const code = Uint8Array.of(
        0x68, 0, 0, 0, 0,
        0x83, 0xec, 0x04,
        0xd9, 0x3c, 0x24,
        0xff, 0x74, 0x24, 0x0c,
        0x51,
        0xe8, 0, 0, 0, 0,
        0x59,
        0x83, 0xc4, 0x0c,
        0x85, 0xc0,
        0x0f, 0x84, 0, 0, 0, 0,
        0xc2, 0x04, 0x00,
    );
    const bytes = new Uint8Array(code.length + 4 * table.length);
    bytes.set(code);
    const view = new DataView(bytes.buffer);
    view.setUint32(1, at + code.length, true);
    view.setInt32(17, stub - (at + 21), true);
    view.setInt32(29, trampoline - (at + 33), true);
    table.forEach((value, i) => view.setUint32(code.length + 4 * i, value, true));
    return bytes;
}

function writeFilter(info: EntryFilterInfo, table: readonly number[]): number | null {
    const at = info.allocCode(assembleFilter(0, 0, 0, table).length);
    return at && writeGuestCode(info.mem, assembleFilter(at, info.stubAddress, info.trampolineAddress, table), at) ? at : null;
}

export const opcodeDescriptor: LibDescriptor = {
    id: 'opcode',
    displayName: 'OPCODE tree builder (static)',
    minConfidence: 1,
    signatures: {
        buildHierarchy: { kind: 'bytes', pattern: PROLOGUE, mask: PROLOGUE_MASK, section: '.text', weight: 1 },
    },
    functions: {
        [NAME]: {
            name: NAME,
            entryProbe: { kind: 'prologue', pattern: new Uint8Array(0), mask: '' },
            externallyResolved: true,
            callingConvention: 'cdecl',
            argCount: 4,
            required: false,
            prologueLen: 6,
            hypercallHandlerId: HANDLER_OPCODE_TREE,
        },
    },
    // Reached when the native kernel declines: the filter runs the original.
    handlers: { [NAME]: () => 0 },
    resolveAdditionalFunctions: resolve,
};
