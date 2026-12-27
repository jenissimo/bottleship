/**
 * inflate_fast of a statically linked zlib 1.2, answered in Wasm (tools/build-wwt-hypercall/inflate_fast.rs).
 *
 * inflate_fast(z_streamp strm, unsigned start) is the loop that decodes literals and matches. All it
 * works on is the stream, its inflate_state and the buffers they name, and inflate() calls it again as
 * long as it finds input and room, so it may stop after any symbol.
 *
 * The native loop stops in front of the end of a block and of anything invalid, with the state as it is
 * there, and has the filter below run the original. That way nothing here has to know the values of
 * `mode` or the addresses of the messages, which differ between the releases of zlib.
 *
 * What does differ and matters is where the fields begin: `head` and `dmax` came in after 1.2.1, `strm`
 * in 1.2.11. From wsize to distbits the order never changed, so one number describes the structure. It
 * is read from the function itself, which loads ten of these fields before its loop.
 *
 * The function is the one that refers to its three messages and not to "invalid block type", which only
 * inflate() and inflateBack() have. Its first instructions must load `strm` from the place of the first
 * argument, because a compiler may pass the arguments of an internal function in registers.
 */

import { savestatesEnabled } from '../../../../savestate/participant';
import { hypercallDataManager } from '../../../cpu/hypercall-data';
import { HANDLER_INFLATE_FAST } from '../../../cpu/inner-loop-handler-ids';
import { Logger, LogCategory } from '../../../logger';
import { writeGuestCode } from '../../../memory/guest-code';
import { Mem } from '../../../memory/mem-accessor';
import type { EntryFilterInfo, HookedFunctionMatch, LibDescriptor, ResolverModuleView } from '../../types';
import { findInflateFast, prologueLength, stateLayout } from './detect';

const NAME = 'inflate_fast';

const IMAGE_SCN_CNT_CODE = 0x20;
const IMAGE_SCN_MEM_EXECUTE = 0x20000000;

const MESSAGES = ['invalid distance too far back', 'invalid distance code', 'invalid literal/length code'];
const OTHER_MESSAGE = 'invalid block type';

function occurrences(bytes: Uint8Array, needle: Uint8Array): number[] {
    const found: number[] = [];
    for (let i = bytes.indexOf(needle[0]!); i !== -1; i = bytes.indexOf(needle[0]!, i + 1)) {
        let k = 1;
        while (k < needle.length && bytes[i + k] === needle[k]) k++;
        if (k === needle.length) found.push(i);
    }
    return found;
}

const text = (s: string): Uint8Array => Uint8Array.from(`${s}\0`, c => c.charCodeAt(0));
const address = (n: number): Uint8Array => Uint8Array.of(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24);

function resolve(view: ResolverModuleView): HookedFunctionMatch[] {
    if (!hypercallDataManager.hasNativeHandler(HANDLER_INFLATE_FAST)) return [];
    // A DLL that is loaded while the program runs cannot be saved with a patch in it.
    if (savestatesEnabled()) return [];
    const sections = (view.module.sections ?? []).map(s => {
        const base = view.module.baseAddress + s.virtualAddress;
        return { base, bytes: Mem.readBytes(base, s.virtualSize), code: (s.characteristics & (IMAGE_SCN_CNT_CODE | IMAGE_SCN_MEM_EXECUTE)) !== 0 };
    });
    const places = [...MESSAGES, OTHER_MESSAGE].map(message => sections.flatMap(
        s => s.bytes ? occurrences(s.bytes, text(message)).map(at => address(s.base + at)) : []));
    for (const { base, bytes, code } of sections) {
        if (!code || !bytes) continue;
        const references = places.map(strings => strings.flatMap(s => occurrences(bytes, s)));
        const at = findInflateFast(bytes, references.slice(0, MESSAGES.length), references[MESSAGES.length]!);
        if (at < 0) continue;
        return [{ name: NAME, address: base + at, prologueLen: prologueLength(bytes, at) }];
    }
    Logger.log(LogCategory.SYSTEM, `[HLE-lib] zlib-inflate: ${view.module.name} has no ${NAME} of a known shape`);
    return [];
}

/**
 *   push  wsize offset
 *   push  dword [esp+0Ch]        ; start
 *   push  dword [esp+0Ch]        ; strm
 *   call  stub                   ; 1: done, 0: the original has to go on
 *   add   esp, 0Ch
 *   test  eax, eax
 *   jz    trampoline
 *   ret
 */
export function assembleFilter(at: number, layout: number, stub: number, trampoline: number): Uint8Array {
    const code = Uint8Array.of(
        0x6a, layout,
        0xff, 0x74, 0x24, 0x0c,
        0xff, 0x74, 0x24, 0x0c,
        0xe8, 0, 0, 0, 0,
        0x83, 0xc4, 0x0c,
        0x85, 0xc0,
        0x0f, 0x84, 0, 0, 0, 0,
        0xc3,
    );
    const view = new DataView(code.buffer);
    view.setInt32(11, stub - (at + 15), true);
    view.setInt32(22, trampoline - (at + 26), true);
    return code;
}

function filter(info: EntryFilterInfo): number | null {
    const layout = stateLayout(info.mem, info.targetAddress);
    const at = info.allocCode(assembleFilter(0, 0, 0, 0).length);
    return layout && at && writeGuestCode(info.mem, assembleFilter(at, layout, info.stubAddress, info.trampolineAddress), at) ? at : null;
}

export const zlibInflateDescriptor: LibDescriptor = {
    id: 'zlib-inflate',
    displayName: 'zlib 1.2 inflate_fast (static)',
    minConfidence: 1,
    signatures: {
        copyright: { kind: 'ascii', text: ' inflate 1.2.', weight: 1 },
        copyrightInCode: { kind: 'ascii', text: ' inflate 1.2.', section: '.text', weight: 1 },
        copyrightInData: { kind: 'ascii', text: ' inflate 1.2.', section: '.data', weight: 1 },
    },
    functions: {
        [NAME]: {
            name: NAME,
            entryProbe: { kind: 'prologue', pattern: new Uint8Array(0), mask: '' },
            externallyResolved: true,
            callingConvention: 'cdecl',
            argCount: 3,
            required: false,
            hypercallHandlerId: HANDLER_INFLATE_FAST,
            entryFilter: filter,
        },
    },
    // Reached when the native loop declines: the filter runs the original.
    handlers: { [NAME]: () => 0 },
    resolveAdditionalFunctions: resolve,
};
