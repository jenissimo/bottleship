// Trap-free guest x86 for the C runtime functions a text parser calls once per character:
// the is* family (one load from the table _pctype points to), abs/labs, and the span
// searches strspn/strcspn/strpbrk; and for _setjmp3, which a script interpreter calls for
// every protected call; and for _errno, which a caller asks around every strtol. The handlers in msvcrt.ts, crt-conv.ts, crt-vc9-abi.ts,
// crt-string.ts and crt-vc9-setjmp.ts give the same answers and stay the path for a load with the stubs off.
// Caller: pe-loader (CRT-module import), via ThunkMemoryManager.stubAllocator.
// Executed against those handlers in tools/tests/crt-char-stubs.test.ts.

import { Logger, LogCategory } from '../core/logger';
import type { StubAllocator } from '../core/thunking/thunk-memory-manager';

/** The masks of ctype.h. _ALPHA there is 0x0100 together with _UPPER and _LOWER. */
export const CTYPE_MASK = {
    isalpha: 0x0103,
    isupper: 0x0001,
    islower: 0x0002,
    isdigit: 0x0004,
    isxdigit: 0x0080,
    isspace: 0x0008,
    ispunct: 0x0010,
    isalnum: 0x0107,
    isprint: 0x0157,
    isgraph: 0x0117,
    iscntrl: 0x0020,
} as const;

type SpanName = 'strspn' | 'strcspn' | 'strpbrk';
export type CrtCharStubName = keyof typeof CTYPE_MASK | 'abs' | 'setjmp' | 'errno' | 'doserrno' | SpanName;
export type CrtCharStubs = Record<CrtCharStubName, number> & { regionBase: number; regionEnd: number };

/** Export (lower-case) -> stub. */
// @transient(constant name table)
export const CRT_CHAR_STUB_EXPORTS: ReadonlyMap<string, CrtCharStubName> = new Map([
    ...(Object.keys(CTYPE_MASK) as CrtCharStubName[]).map((name) => [name, name] as const),
    ['abs', 'abs'], ['labs', 'abs'],
    ['strspn', 'strspn'], ['strcspn', 'strcspn'], ['strpbrk', 'strpbrk'],
    ['_setjmp3', 'setjmp'], ['_setjmp', 'setjmp'],
    ['_errno', 'errno'], ['__doserrno', 'doserrno'],
]);

const REGION_SIZE = 512;

/**
 * Emit the stubs. All are cdecl leaves over their arguments: they touch EAX, ECX, EDX, EFLAGS
 * and their own stack, so a preemption anywhere inside is safe.
 *
 * The character is taken as a byte. The C standard gives is* a meaning only for EOF and
 * 0..255; EOF lands on entry 255, which is empty like the table's own EOF entry.
 */
export function writeCrtCharStubs(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    addresses: { ctypeTable: number; errno: number; dosErrno: number },
    regionSize = REGION_SIZE,
): CrtCharStubs {
    const base = allocator.alloc(regionSize, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    let off = base;
    const w = (...bytes: number[]) => {
        if (off + bytes.length > base + regionSize) throw new Error(`[crt-char-stubs] emit past the ${regionSize}B region`);
        for (const b of bytes) mem[off++] = b & 0xFF;
    };
    const u32 = (v: number) => w(v, v >>> 8, v >>> 16, v >>> 24);
    /** jcc rel8 back to `target`. */
    const jccTo = (cc: number, target: number) => w(cc, target - (off + 2));
    /** jcc rel8 forward; `bind` patches it. */
    const jcc = (cc: number): number => { w(cc, 0); return off - 1; };
    const bind = (at: number) => { mem[at] = off - (at + 1); };

    //   0F B6 44 24 04        movzx eax, byte [esp+4]
    //   0F B7 04 45 <table>   movzx eax, word [eax*2 + table]
    //   25 <mask>             and   eax, mask               ; the CRT returns the bits, not 1
    //   C3                    ret
    const emitClass = (mask: number): number => {
        const stub = off;
        w(0x0F, 0xB6, 0x44, 0x24, 0x04);
        w(0x0F, 0xB7, 0x04, 0x45); u32(addresses.ctypeTable);
        w(0x25); u32(mask);
        w(0xC3);
        return stub;
    };

    // int abs(int): INT_MIN stays INT_MIN.
    //   8B 44 24 04  mov eax, [esp+4]
    //   99           cdq
    //   31 D0        xor eax, edx
    //   29 D0        sub eax, edx
    //   C3           ret
    const emitAbs = (): number => {
        const stub = off;
        w(0x8B, 0x44, 0x24, 0x04, 0x99, 0x31, 0xD0, 0x29, 0xD0, 0xC3);
        return stub;
    };

    // int _setjmp3(jmp_buf, count, ...): the layout of crt-vc9-setjmp.ts.
    const emitSetjmp = (): number => {
        const stub = off;
        w(0x8B, 0x44, 0x24, 0x04);                          // mov  eax, [esp+4]
        w(0x85, 0xC0); const noBuffer = jcc(0x74);          // test eax, eax ; jz none
        w(0x89, 0x28);                                      // mov  [eax], ebp
        w(0x89, 0x58, 0x04);                                // mov  [eax+4], ebx
        w(0x89, 0x70, 0x08);                                // mov  [eax+8], esi
        w(0x89, 0x78, 0x0C);                                // mov  [eax+12], edi
        w(0x89, 0x60, 0x10);                                // mov  [eax+16], esp
        w(0x8B, 0x0C, 0x24, 0x89, 0x48, 0x14);              // mov  ecx, [esp] ; mov [eax+20], ecx
        w(0x64, 0x8B, 0x0D, 0, 0, 0, 0);                    // mov  ecx, fs:[0]
        w(0x89, 0x48, 0x18);                                // mov  [eax+24], ecx
        w(0x31, 0xC0, 0xC3);                                // xor  eax, eax ; ret
        bind(noBuffer);
        w(0x83, 0xC8, 0xFF, 0xC3);                          // none: or eax, -1 ; ret
        return stub;
    };

    /**
     * The CRT's own algorithm: a 256-bit map of the set on the stack, then one bit test per
     * character. The terminator's bit decides where the scan ends without a second compare:
     * clear for strspn (a character outside the set stops it), set for the other two.
     */
    const emitSpan = (name: SpanName): number => {
        const stub = off;
        w(0x8B, 0x54, 0x24, 0x08);                          // mov  edx, [esp+8]     ; set
        w(0x85, 0xD2); const noSet = jcc(0x74);             // test edx, edx ; jz none
        w(0x83, 0x7C, 0x24, 0x04, 0x00);                    // cmp  dword [esp+4], 0 ; string
        const noString = jcc(0x74);                         // jz   none
        for (let i = 0; i < 8; i++) w(0x6A, 0x00);          // push 0                ; map = [esp..esp+31]
        const fill = off;
        w(0x0F, 0xB6, 0x02);                                // movzx eax, byte [edx]
        w(0x42);                                            // inc  edx
        w(0x0F, 0xAB, 0x04, 0x24);                          // bts  [esp], eax
        w(0x85, 0xC0); jccTo(0x75, fill);                   // test eax, eax ; jnz fill
        if (name === 'strspn') w(0x83, 0x24, 0x24, 0xFE);   // and  dword [esp], ~1
        w(0x8B, 0x54, 0x24, 0x24);                          // mov  edx, [esp+36]    ; string
        const scan = off;
        w(0x0F, 0xB6, 0x02);                                // movzx eax, byte [edx]
        w(0x42);                                            // inc  edx
        w(0x0F, 0xA3, 0x04, 0x24);                          // bt   [esp], eax
        jccTo(name === 'strspn' ? 0x72 : 0x73, scan);       // jc / jnc scan
        if (name === 'strpbrk') {
            w(0x85, 0xC0);                                  // test eax, eax
            w(0x8D, 0x42, 0xFF);                            // lea  eax, [edx-1]
            const found = jcc(0x75);                        // jnz  found
            w(0x31, 0xC0);                                  // xor  eax, eax
            bind(found);
        } else {
            w(0x8D, 0x42, 0xFF);                            // lea  eax, [edx-1]
            w(0x2B, 0x44, 0x24, 0x24);                      // sub  eax, [esp+36]
        }
        w(0x83, 0xC4, 0x20);                                // add  esp, 32
        w(0xC3);                                            // ret
        bind(noSet); bind(noString);
        w(0x31, 0xC0, 0xC3);                                // none: xor eax, eax ; ret
        return stub;
    };

    /** mov eax, address ; ret */
    const emitAddress = (address: number): number => {
        const stub = off;
        w(0xB8); u32(address); w(0xC3);
        return stub;
    };

    const stubs = {} as Record<CrtCharStubName, number>;
    for (const [name, mask] of Object.entries(CTYPE_MASK)) stubs[name as keyof typeof CTYPE_MASK] = emitClass(mask);
    stubs.abs = emitAbs();
    stubs.setjmp = emitSetjmp();
    stubs.errno = emitAddress(addresses.errno);
    stubs.doserrno = emitAddress(addresses.dosErrno);
    for (const name of ['strspn', 'strcspn', 'strpbrk'] as const) stubs[name] = emitSpan(name);

    Logger.log(LogCategory.SYSTEM,
        `CRT character stubs emitted (${off - base}B) at 0x${base.toString(16)}, ctype table 0x${addresses.ctypeTable.toString(16)}`);

    return { ...stubs, regionBase: base, regionEnd: base + regionSize };
}
