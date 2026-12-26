import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Msvcrt } from '../../src/worker/modules/msvcrt';
import { System } from '../../src/worker/core/system';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { VirtualFileSystem } from '../../src/worker/runtime/filesystem/vfs';
import { msvcrtModule } from '../../src/worker/api/msvcrt.api';
import { registerVc9IoExports } from '../../src/worker/modules/crt-vc9-io';
import { installFakeOpfs } from './fixtures/fake-opfs';
let crt: any, vfs: VirtualFileSystem, mem: Uint8Array, fp: number, errno: number;
let saved: any, oldMem: any, oldNavigator: unknown, seq = 0;
let deny: (p: number, n: number, perms: string) => boolean;
const POS = 0x103;
const setPos = (n: bigint) => new DataView(mem.buffer).setBigInt64(POS, n, true);
const handle = () => crt.fileStreams.get(fp).handle;
const stream = () => crt.fileStreams.get(fp);
beforeEach(async () => {
    const sys = System.getInstance() as any;
    saved = { fileSystem: sys.fileSystem, process: sys.process };
    oldMem = Object.fromEntries(['memoryGetter', 'validateRange', 'getRegion'].map(k => [k, (Mem as any)[k]]));
    oldNavigator = globalThis.navigator;
    installFakeOpfs();
    vfs = new VirtualFileSystem();
    await vfs.initOverlay(`test:fpos-${++seq}`);
    mem = new Uint8Array(0x10000);
    deny = () => false;
    const check = (p: number, n: number, perms: string) => p > 0 && p + n <= mem.length && !deny(p, n, perms);
    Mem.bind(() => mem, check);
    let heap = 0x1000;
    errno = 0x77;
    crt = Object.create(Msvcrt.prototype);
    Object.assign(crt, { fileStreams: new Map(), temporaryFiles: new Map(), fds: new Map(),
        useRealFileStructs: false, currentLocale: 'C',
        malloc: (n: number) => { const p = heap; heap += n; return p; },
        free: () => {}, setErrno: (n: number) => { errno = n; return true; },
        memset: (p: number, c: number, n: number) => mem.fill(c, p, p + n),
    });
    sys.fileSystem = vfs;
    sys.process = { addressSpace: { validateRange: check } };
    const h = vfs.openSync('C:\\data.bin', 0xc0000000, 2)!;
    vfs.writeSync(h, Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x41, 0]));
    vfs.setPosition(h, 0, 0);
    crt.fds.set(3, h);
    fp = crt.createFileStream(3, h, 'r+b');
});
afterEach(async () => {
    await vfs.flushAll();
    Object.assign(System.getInstance(), saved);
    Object.assign(Mem, oldMem);
    (globalThis as any).navigator = oldNavigator;
});
test("the 64-bit calls take the offset in two words and return the position in EDX:EAX", () => {
    const reg32 = new Int32Array(8), exports: Record<string, any> = {};
    crt.process = { v86: { cpu: { reg32 } } };
    registerVc9IoExports(exports, { process: crt.process, fseek: (...a: [number, number, number]) => crt.fseek(...a),
        ftell: (a: number) => crt.ftell(a), tell: (a: number) => crt.tell(a), filelength: (a: number) => crt.filelength(a) } as never);
    const call = (name: string, ...args: number[]) => {
        reg32[2] = 0x55;
        const low = exports[name]({}, mem, args) >>> 0;
        return (BigInt(reg32[2]!) << 32n) | BigInt(low);
    };
    const seek = (offset: bigint, origin: number) => exports._fseeki64({}, mem,
        [fp, Number(offset & 0xffffffffn), Number((offset >> 32n) & 0xffffffffn), origin]);
    expect(seek(0n, 2)).toBe(0); expect(call("_ftelli64", fp)).toBe(6n);
    expect(seek(-2n, 2)).toBe(0); expect(call("_ftelli64", fp)).toBe(4n);
    expect(seek(-3n, 1)).toBe(0); expect(call("_telli64", 3)).toBe(1n);
    expect(seek(0x1_8000_0007n, 0)).toBe(0); expect(call("_ftelli64", fp)).toBe(0x1_8000_0007n);
    for (const [offset, origin] of [[-1n, 0], [-7n, 2], [0n, 3]] as const) {
        errno = 0;
        expect(seek(offset, origin)).toBe(-1); expect(errno).toBe(22);
        expect(call("_ftelli64", fp)).toBe(0x1_8000_0007n);
    }
    expect(call("_filelengthi64", 3)).toBe(6n);
    expect(call("_filelengthi64", 99)).toBe(-1n);
    expect(msvcrtModule.functions.find(f => f.name === "_fseeki64")!.params.length).toBe(4);
});

test("a pushed-back character counts as unread for ftell and a relative fseek", () => {
    expect(crt.fgetc(fp)).toBe(0xff); expect(crt.fgetc(fp)).toBe(0xd8);
    stream().ungetChar = 0xd8;
    expect(crt.ftell(fp)).toBe(1);
    expect(crt.fseek(fp, 0, 1)).toBe(0); expect(stream().ungetChar).toBe(-1);
    expect(crt.fgetc(fp)).toBe(0xd8);
});

test('fgetpos/fsetpos are cdecl with two arguments', () => {
    for (const name of ['fgetpos', 'fsetpos']) {
        const descriptor = msvcrtModule.functions.find(f => f.name === name)!;
        expect(descriptor.callingConvention).toBe('cdecl'); expect(descriptor.params.length).toBe(2);
    }
});
test('a negative position fails with EINVAL and leaves the stream where it was', () => {
    setPos(-1n);
    expect(crt.fsetpos(fp, POS)).toBe(-1); expect(errno).toBe(22);
    expect(handle().position).toBe(0); expect(crt.fgetc(fp)).toBe(0xff); expect(handle().position).toBe(1);
});
for (const position of [0n, 0x80000000n, 0x100000007n, BigInt(Number.MAX_SAFE_INTEGER)]) {
    test(`fpos_t roundtrip writes and reads all eight bytes at ${position}`, () => {
        mem.fill(0x7d, POS - 1, POS + 9);
        vfs.setPosition(handle(), Number(position), 0);
        expect(crt.fgetpos(fp, POS)).toBe(0);
        expect(new DataView(mem.buffer).getBigInt64(POS, true)).toBe(position);
        expect(mem[POS - 1]).toBe(0x7d); expect(mem[POS + 8]).toBe(0x7d);
        vfs.setPosition(handle(), 1, 0);
        expect(crt.fsetpos(fp, POS)).toBe(0); expect(handle().position).toBe(Number(position));
        expect(errno).toBe(0x77);
    });
}
test('invalid signed or inexact 64-bit positions preserve cursor, EOF, errors and pushback', () => {
    vfs.setPosition(handle(), 4, 0);
    stream().eof = true; stream().err = true; stream().ungetChar = 0x41; stream().ungetWide = 0x42;
    for (const n of [-1n, -0x100000000n, -0x8000000000000000n, 0x20000000000000n, 0x7fffffffffffffffn]) {
        setPos(n); expect(crt.fsetpos(fp, POS)).toBe(-1); expect(errno).toBe(22);
        expect(handle().position).toBe(4); expect(stream().eof).toBe(true); expect(stream().err).toBe(true);
        expect(stream().ungetChar).toBe(0x41); expect(stream().ungetWide).toBe(0x42);
    }
});
test('successful fsetpos clears EOF and both pushbacks but preserves existing error', () => {
    stream().eof = true; stream().err = true; stream().ungetChar = 0x41; stream().ungetWide = 0x42;
    setPos(2n); expect(crt.fsetpos(fp, POS)).toBe(0); expect(handle().position).toBe(2);
    expect(stream().eof).toBe(false); expect(stream().err).toBe(true);
    expect(stream().ungetChar).toBe(-1); expect(stream().ungetWide).toBeUndefined();
    expect(crt.fgetc(fp)).toBe(0xff); expect(errno).toBe(0x77);
});
test('both APIs reject null, wrapped, truncated and denied full-width position pointers atomically', () => {
    vfs.setPosition(handle(), 2, 0); stream().eof = true;
    for (const api of ['fgetpos', 'fsetpos']) for (const ptr of [0, -1, 0xfffffffc, mem.length - 4]) {
        const before = mem.slice(); expect(crt[api](fp, ptr)).toBe(-1); expect(errno).toBe(22);
        expect(mem).toEqual(before); expect(handle().position).toBe(2); expect(stream().eof).toBe(true);
    }
    deny = (p, n) => p <= POS + 7 && p + n > POS + 7;
    for (const api of ['fgetpos', 'fsetpos']) {
        const before = mem.slice(); expect(crt[api](fp, POS)).toBe(-1); expect(errno).toBe(22);
        expect(mem).toEqual(before); expect(handle().position).toBe(2);
    }
});
test('fsetpos reads a read-only fpos_t while fgetpos requires a writable whole record', () => {
    setPos(3n); deny = (p, n, perms) => p <= POS + 7 && p + n > POS && perms.includes('w');
    expect(crt.fsetpos(fp, POS)).toBe(0); expect(handle().position).toBe(3);
    expect(crt.fgetpos(fp, POS)).toBe(-1); expect(errno).toBe(22);
    expect(new DataView(mem.buffer).getBigInt64(POS, true)).toBe(3n);
});
test('fgetpos observes binary pushback without consuming it or clearing indicators', () => {
    expect(crt.fgetc(fp)).toBe(0xff); expect(crt.ungetc(0xab, fp)).toBe(0xab); stream().err = true;
    expect(crt.fgetpos(fp, POS)).toBe(0); expect(new DataView(mem.buffer).getBigInt64(POS, true)).toBe(0n);
    expect(handle().position).toBe(1); expect(stream().ungetChar).toBe(0xab); expect(stream().err).toBe(true);
    expect(crt.fgetc(fp)).toBe(0xab);
});
test('fgetpos rejects an inexact VFS position without changing output', () => {
    handle().position = 2 ** 53; mem.fill(0xcd, POS, POS + 8);
    expect(crt.fgetpos(fp, POS)).toBe(-1); expect(errno).toBe(22);
    expect(mem.slice(POS, POS + 8)).toEqual(new Uint8Array(8).fill(0xcd));
});

/** A stream over `text`, opened with `mode`. */
const open = (text: string, mode: string) => {
    const h = vfs.openSync(`C:\\text-${seq}-${mode}-${text.length}.txt`, 0xc0000000, 2)!;
    vfs.writeSync(h, Uint8Array.from(text, c => c.charCodeAt(0)));
    vfs.setPosition(h, 0, 0);
    return crt.createFileStream(9, h, mode) as number;
};
const BUF = 0x4000;
const bytesAt = (n: number) => String.fromCharCode(...mem.subarray(BUF, BUF + n));
const read = (f: number, size: number, count: number) => crt.fread({}, mem, BUF, size, count, f);
const isAtEnd = (f: number) => {
    // feof is a macro over FILE._flag in a program built with MSVC.
    const flag = Mem.readUint32(f + Msvcrt.MSVC_FILE_FLAG_OFF)! & Msvcrt.MSVC_IOEOF ? 1 : 0;
    expect(crt.feof_fn(f)).toBe(flag);
    return flag;
};

test("only a read that wanted more than there is reports the end of the file", () => {
    const f = open("abcdef", "rb");
    expect([read(f, 1, 6), isAtEnd(f)]).toEqual([6, 0]);
    expect([read(f, 1, 1), isAtEnd(f)]).toEqual([0, 1]);
    expect([crt.fseek(f, 0, 0), isAtEnd(f)]).toEqual([0, 0]);
    expect([read(f, 4, 2), isAtEnd(f), bytesAt(6)]).toEqual([1, 1, "abcdef"]);
    crt.fseek(f, -1, 2);
    expect([crt.fgetc(f), isAtEnd(f), crt.fgetc(f), isAtEnd(f)]).toEqual([0x66, 0, -1, 1]);
});

test("fread and fscanf start with the character that ungetc put back", () => {
    const f = open("12 34", "rb");
    expect([crt.fgetc(f), crt.ungetc(0x39, f), read(f, 1, 3), bytesAt(3)]).toEqual([0x31, 0x39, 3, "92 "]);
    expect([crt.fgetc(f), crt.ungetc(0x37, f)]).toEqual([0x33, 0x37]);
    crt.readCString = (p: number) => { let s = ""; while (mem[p]) s += String.fromCharCode(mem[p++]!); return s; };
    mem.set([0x25, 0x64, 0], 0x5000);
    expect([crt.fscanf({ cpu: null }, [f, 0x5000, BUF]), Mem.readUint32(BUF), isAtEnd(f)]).toEqual([1, 74, 1]);
});

test("a text stream reads the same characters through every call", () => {
    const text = "one\r\n\r\ntwo\rthree\r\r\nfour\r";
    const expected = "one\n\ntwo\rthree\r\nfour\r";
    const all = (take: (f: number) => string) => { const f = open(text, "r"); let s = ""; for (;;) { const got = take(f); if (!got) { expect(isAtEnd(f)).toBe(1); return s; } s += got; } };
    expect(all(f => { const c = crt.fgetc(f); return c < 0 ? "" : String.fromCharCode(c); })).toBe(expected);
    expect(all(f => { mem.fill(0, BUF, BUF + 64); return crt.fgets(BUF, 32, f) ? bytesAt(mem.indexOf(0, BUF) - BUF) : ""; })).toBe(expected);
    for (let n = 1; n <= 24; n++) expect(all(f => bytesAt(read(f, 1, n)))).toBe(expected);
    expect(open(text, "rb") && read(open(text, "rb"), 1, 64)).toBe(text.length);
});

test("Ctrl-Z ends a text stream for good, a binary one reads it", () => {
    const text = "ab\x1acd";
    const f = open(text, "rt");
    expect([read(f, 1, 9), bytesAt(2), isAtEnd(f), read(f, 1, 9), crt.fgetc(f), crt.fgets(BUF, 9, f)]).toEqual([2, "ab", 1, 0, -1, 0]);
    expect(read(open(text, "rb"), 1, 9)).toBe(5);
});

test("fscanf in text mode does not see the CR of a line end", () => {
    const f = open("first line\r\nsecond\r\n", "r");
    crt.readCString = (p: number) => { let s = ""; while (mem[p]) s += String.fromCharCode(mem[p++]!); return s; };
    mem.set(Array.from("%[^\n]%c\0", c => c.charCodeAt(0)), 0x5000);
    const line = () => { mem.fill(0, BUF, BUF + 64); const n = crt.fscanf({ cpu: null }, [f, 0x5000, BUF, 0x5100]); return [n, bytesAt(mem.indexOf(0, BUF) - BUF), mem[0x5100]]; };
    expect(line()).toEqual([2, "first line", 10]);
    expect(crt.ftell(f)).toBe(12);
    expect(line()).toEqual([2, "second", 10]);
    expect(isAtEnd(f)).toBe(0);
    expect(line()[0]).toBe(-1);
    expect(isAtEnd(f)).toBe(1);
});

test("without a letter in the mode _fmode decides", () => {
    crt.fmodeAddr = 0x5200;
    Mem.writeUint32(0x5200, 0x8000);
    expect([read(open("a\r\n", "r"), 1, 9), read(open("a\r\n", "rt"), 1, 9)]).toEqual([3, 2]);
    Mem.writeUint32(0x5200, 0x4000);
    expect(read(open("a\r\n", "r"), 1, 9)).toBe(2);
});
