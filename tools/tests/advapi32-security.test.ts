/**
 * Access checks as programs make them: read the descriptor of a file, impersonate oneself, open
 * the thread token and ask AccessCheck. The error codes and the order of the checks are the ones
 * Wine's tests found on Windows.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Advapi32 } from "../../src/worker/modules/advapi32";
import { PROCESS_TOKEN } from "../../src/worker/modules/advapi32-security";
import { USER_SID, sid, sidBytes } from "../../src/worker/modules/advapi32-token";
import { advapi32Module } from "../../src/worker/api/advapi32.api";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { ThreadState, type Thread } from "../../src/worker/core/scheduler/types";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const CURRENT_THREAD = 0xfffffffe;
const FILE_READ = 0x00120089, FILE_WRITE = 0x00120116, FILE_EXECUTE = 0x001200a0, FILE_ALL = 0x001f01ff;
const READ_CONTROL = 0x20000, WRITE_DAC = 0x40000, MAXIMUM_ALLOWED = 0x02000000, ACCESS_SYSTEM_SECURITY = 0x01000000;
const OWNER = 1, GROUP = 2, DACL = 4, SACL = 8;
const SE_FILE_OBJECT = 1, SE_KERNEL_OBJECT = 6, SE_REGISTRY_KEY = 4;
const EVERYONE = sid(1, 0), ADMINISTRATORS = sid(5, 32, 544), USERS = sid(5, 32, 545);

const NAME = 0x1000, MAPPING = 0x1400, PRIVS = 0x1500, PRIVS_SIZE = 0x1540, GRANTED = 0x1544, STATUS = 0x1548;
const OUT = 0x1600, SD = 0x1700, ACL = 0x1800, SID_A = 0x1a00, SID_B = 0x1a80, HEAP = 0x4000;

let mem: Uint8Array;
let view: DataView;
let sched: Scheduler;
let exports: Record<string, any>;
let saved: { scheduler: unknown; process: unknown; fileSystem: unknown; registry: unknown };

const u16 = (at: number) => view.getUint16(at, true);
const u32 = (at: number) => view.getUint32(at, true);
const put32 = (at: number, value: number) => view.setUint32(at, value, true);
const lastError = () => sched.getLastError();

function call(name: string, ...args: number[]): number {
    const result = exports[name]!({ esp: 0x800 }, mem, args);
    const declared = advapi32Module.functions!.find(f => f.name === name)!.params.length;
    if (typeof result !== "number") expect([name, result.stackCleanup]).toEqual([name, declared * 4]);
    return (typeof result === "number" ? result : result.value) >>> 0;
}
const putSid = (at: number, value: ReturnType<typeof sid>) => { mem.set(sidBytes(value), at); return at; };
const sidAt = (at: number) => mem.slice(at, at + 8 + mem[at + 1]! * 4);

beforeEach(() => {
    mem = new Uint8Array(0x10000);
    view = new DataView(mem.buffer);
    Mem.bind(() => mem);
    sched = new Scheduler();
    const thread = (id: number): Thread => ({
        id, handle: SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id }),
        state: ThreadState.RUNNING, context: null,
        stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000,
        startAddress: 0x00401000, parameter: 0, waitInfo: null, exitCode: null,
        tlsValues: new Map(), lastError: 0, suspendCount: 0, priority: 0,
        lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: 0, kernelPinCount: 0,
        apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
    });
    for (const id of [1, 2]) (sched as any).threads.set(id, thread(id));
    (sched as any).currentThreadId = 1;
    let heap = HEAP;
    const system = System.getInstance() as any;
    saved = { scheduler: system.scheduler, process: system.process, fileSystem: system.fileSystem, registry: system.registry };
    system.scheduler = sched;
    system.process = {
        resourceProvider: system.resourceProvider, getCurrentMemory: () => mem,
        memory: { alloc: (n: number) => { const p = heap; heap += (n + 15) & ~15; return p; }, allocHeapBlock(n: number) { return this.alloc(n); } },
    };
    system.fileSystem = {
        resolvePath: (p: string) => p.toLowerCase(),
        directoryExists: (p: string) => p === "c:\\game",
        fileExists: (p: string) => p === "c:\\game\\a.txt",
    };
    system.registry = { open: (root: string, key: string) => root === "HKCU" && key === "Software" ? "HKCU\\Software" : null };
    const module = new Advapi32();
    module.initialize(system.process);
    exports = module.exports;
    [FILE_READ, FILE_WRITE, FILE_EXECUTE, FILE_ALL].forEach((mask, i) => put32(MAPPING + i * 4, mask));
    put32(PRIVS_SIZE, 20);
});

afterEach(() => { Object.assign(System.getInstance() as any, saved); });

function impersonationToken(level = 2): number {
    expect(call("DuplicateToken", PROCESS_TOKEN, level, OUT)).toBe(1);
    return u32(OUT);
}
function check(descriptor: number, token: number, desired: number): { answer: number; granted: number; status: number } {
    put32(GRANTED, 0x1abe11ed);
    put32(STATUS, 0x1abe11ed);
    const answer = call("AccessCheck", descriptor, token, desired, MAPPING, PRIVS, PRIVS_SIZE, GRANTED, STATUS);
    return { answer, granted: u32(GRANTED), status: u32(STATUS) };
}
const untouched = { answer: 0, granted: 0x1abe11ed, status: 0x1abe11ed };
const refused = { answer: 1, granted: 0, status: 0 };
const allowed = (granted: number) => ({ answer: 1, granted: granted >>> 0, status: 1 });

/** An absolute descriptor over ACL, owned by the administrators. */
function descriptorWithAcl(): void {
    expect(call("InitializeAcl", ACL, 256, 2)).toBe(1);
    expect(call("InitializeSecurityDescriptor", SD, 1)).toBe(1);
    put32(SD + 4, putSid(SID_A, ADMINISTRATORS));
    put32(SD + 8, putSid(SID_B, USERS));
    expect(call("SetSecurityDescriptorDacl", SD, 1, ACL, 0)).toBe(1);
}
const allow = (mask: number, who: ReturnType<typeof sid>) => call("AddAccessAllowedAce", ACL, 2, mask, putSid(SID_A + 0x40, who));
const deny = (mask: number, who: ReturnType<typeof sid>) => call("AddAccessDeniedAce", ACL, 2, mask, putSid(SID_A + 0x40, who));

function named(name: string, type: number, info: number, ...pointers: number[]): number {
    mem.fill(0, NAME, NAME + 0x200);
    [...name].forEach((c, i) => { mem[NAME + i] = c.charCodeAt(0); });
    return call("GetNamedSecurityInfoA", NAME, type, info, ...pointers);
}

describe("access control lists", () => {
    test("InitializeAcl writes the header and checks size and revision", () => {
        mem.fill(0xa5, ACL, ACL + 64);
        expect(call("InitializeAcl", ACL, 64, 2)).toBe(1);
        expect([...mem.slice(ACL, ACL + 9)]).toEqual([2, 0, 64, 0, 0, 0, 0, 0, 0xa5]);
        expect(call("InitializeAcl", ACL, 7, 2)).toBe(0);
        expect(lastError()).toBe(122);
        expect(call("InitializeAcl", ACL, 64, 1)).toBe(0);
        expect(lastError()).toBe(87);
    });

    test("an ACE is type, flags, size, mask and the SID, behind the one before it", () => {
        call("InitializeAcl", ACL, 60, 2);
        expect(allow(0x11, EVERYONE)).toBe(1);
        expect(deny(0x22, ADMINISTRATORS)).toBe(1);
        expect(u16(ACL + 4)).toBe(2);
        const first = ACL + 8, second = first + 20;
        expect([mem[first], mem[first + 1], u16(first + 2), u32(first + 4)]).toEqual([0, 0, 20, 0x11]);
        expect(sidAt(first + 8)).toEqual(sidBytes(EVERYONE));
        expect([mem[second], u16(second + 2), u32(second + 4)]).toEqual([1, 24, 0x22]);
        expect(sidAt(second + 8)).toEqual(sidBytes(ADMINISTRATORS));

        expect(allow(1, EVERYONE)).toBe(0); // 8 + 20 + 24 + 20 > 60
        expect(lastError()).toBe(1344);
        expect(u16(ACL + 4)).toBe(2);
    });

    test("a bad SID, ACL or revision is named", () => {
        call("InitializeAcl", ACL, 64, 2);
        expect(call("AddAccessAllowedAce", ACL, 2, 1, 0)).toBe(0);
        expect(lastError()).toBe(1337);
        expect(call("AddAccessAllowedAce", ACL, 5, 1, putSid(SID_A, EVERYONE))).toBe(0);
        expect(lastError()).toBe(1306);
        mem[ACL] = 0;
        expect(allow(1, EVERYONE)).toBe(0);
        expect(lastError()).toBe(1336);
    });
});

describe("tokens", () => {
    test("a thread has a token between ImpersonateSelf and RevertToSelf, and only that thread", () => {
        expect(call("OpenThreadToken", CURRENT_THREAD, 8, 0, OUT)).toBe(0);
        expect(lastError()).toBe(1008);

        expect(call("ImpersonateSelf", 2)).toBe(1);
        expect(call("OpenThreadToken", CURRENT_THREAD, 8, 0, OUT)).toBe(1);
        const token = u32(OUT);
        expect(token).not.toBe(0);
        const other = (sched as any).threads.get(2) as Thread;
        expect(call("OpenThreadToken", other.handle, 8, 0, OUT)).toBe(0);
        expect(lastError()).toBe(1008);

        // TokenType, TokenImpersonationLevel
        expect(call("GetTokenInformation", token, 8, OUT, 4, OUT + 4)).toBe(1);
        expect(u32(OUT)).toBe(2);
        expect(call("GetTokenInformation", token, 9, OUT, 4, OUT + 4)).toBe(1);
        expect(u32(OUT)).toBe(2);
        expect(call("GetTokenInformation", PROCESS_TOKEN, 8, OUT, 4, OUT + 4)).toBe(1);
        expect(u32(OUT)).toBe(1);

        expect(call("RevertToSelf")).toBe(1);
        expect(call("OpenThreadToken", CURRENT_THREAD, 8, 0, OUT)).toBe(0);
        expect(lastError()).toBe(1008);
    });

    test("an anonymous thread token cannot be opened; a level cannot be raised", () => {
        call("ImpersonateSelf", 0);
        expect(call("OpenThreadToken", CURRENT_THREAD, 8, 0, OUT)).toBe(0);
        expect(lastError()).toBe(1347);
        expect(call("DuplicateToken", impersonationToken(1), 2, OUT)).toBe(0);
        expect(lastError()).toBe(1346);
        expect(call("ImpersonateSelf", 4)).toBe(0);
        expect(lastError()).toBe(87);
        expect(call("DuplicateToken", 0x7777, 2, OUT)).toBe(0);
        expect(lastError()).toBe(6);
    });

    test("CheckTokenMembership knows the groups of an ordinary user", () => {
        const member = (who: ReturnType<typeof sid>) => {
            put32(OUT, 0xdeadbeef);
            expect(call("CheckTokenMembership", 0, putSid(SID_A, who), OUT)).toBe(1);
            return u32(OUT);
        };
        expect([EVERYONE, USERS, USER_SID, ADMINISTRATORS].map(member)).toEqual([1, 1, 1, 0]);
    });
});

test("MapGenericMask replaces each generic right by its mapping", () => {
    const map = (mask: number) => { put32(OUT, mask); call("MapGenericMask", OUT, MAPPING); return u32(OUT); };
    expect(map(0x80000000)).toBe(FILE_READ);
    expect(map(0x40000000)).toBe(FILE_WRITE);
    expect(map(0x20000001)).toBe(FILE_EXECUTE | 1);
    expect(map(0x10000000)).toBe(FILE_ALL);
    expect(map(0x00010000)).toBe(0x00010000);
});

describe("AccessCheck", () => {
    test("without a DACL everything is granted, with an empty one nothing", () => {
        const token = impersonationToken();
        descriptorWithAcl();
        expect(check(SD, token, FILE_READ)).toEqual(refused);
        expect(lastError()).toBe(5);
        call("SetSecurityDescriptorDacl", SD, 1, 0, 0);
        expect(check(SD, token, FILE_READ)).toEqual(allowed(FILE_READ));
        expect(check(SD, token, MAXIMUM_ALLOWED)).toEqual(allowed(FILE_ALL));
        call("SetSecurityDescriptorDacl", SD, 0, 0, 0);
        expect(check(SD, token, FILE_WRITE)).toEqual(allowed(FILE_WRITE));
        expect(u32(PRIVS)).toBe(0);
    });

    test("the first ACE that speaks of a right decides it, and only for SIDs of the token", () => {
        const token = impersonationToken();
        descriptorWithAcl();
        allow(FILE_ALL, ADMINISTRATORS);
        expect(check(SD, token, FILE_READ)).toEqual(refused);
        deny(0x2, USERS);
        allow(FILE_READ | 0x2, EVERYONE);
        deny(0x1, USER_SID);
        expect(check(SD, token, FILE_READ)).toEqual(allowed(FILE_READ));
        expect(check(SD, token, 0x2)).toEqual(refused);
        expect(check(SD, token, FILE_READ | 0x2)).toEqual(refused);
        expect(check(SD, token, MAXIMUM_ALLOWED)).toEqual(allowed(FILE_READ));
    });

    test("generic rights in an ACE are mapped, an inherit-only ACE does not count", () => {
        const token = impersonationToken();
        descriptorWithAcl();
        allow(0x80000000, EVERYONE);
        expect(check(SD, token, FILE_READ)).toEqual(allowed(FILE_READ));
        mem[ACL + 9] = 8;
        expect(check(SD, token, FILE_READ)).toEqual(refused);
    });

    test("an owner may always read the descriptor and change its DACL", () => {
        const token = impersonationToken();
        descriptorWithAcl();
        putSid(SID_A, USER_SID);
        expect(check(SD, token, READ_CONTROL | WRITE_DAC)).toEqual(allowed(READ_CONTROL | WRITE_DAC));
        expect(check(SD, token, READ_CONTROL | 1)).toEqual(refused);
    });

    test("the audit list needs a privilege", () => {
        const token = impersonationToken();
        descriptorWithAcl();
        expect(check(SD, token, ACCESS_SYSTEM_SECURITY)).toEqual(refused);
        expect(lastError()).toBe(1314);
    });

    test("a check that cannot be made fails and leaves the outputs alone", () => {
        const token = impersonationToken();
        descriptorWithAcl();
        const fails = (error: number, descriptor: number, handle: number, desired: number) => {
            expect([error, check(descriptor, handle, desired)]).toEqual([error, untouched]);
            expect(lastError()).toBe(error);
        };
        fails(1360, SD, token, 0x80000000);
        fails(1309, SD, PROCESS_TOKEN, FILE_READ);
        fails(6, SD, 0x7777, FILE_READ);
        fails(1346, SD, impersonationToken(0), FILE_READ);
        fails(1338, 0, token, FILE_READ);
        put32(SD + 8, 0);
        fails(1338, SD, token, FILE_READ);

        put32(PRIVS_SIZE, 19);
        fails(122, SD, token, FILE_READ);
        expect(u32(PRIVS_SIZE)).toBe(20);
        expect(call("AccessCheck", SD, token, FILE_READ, MAPPING, 0, PRIVS_SIZE, GRANTED, STATUS)).toBe(0);
        expect(lastError()).toBe(998);
        expect(call("AccessCheck", SD, token, FILE_READ, MAPPING, PRIVS, 0, GRANTED, STATUS)).toBe(0);
        expect(lastError()).toBe(998);
    });
});

describe("GetNamedSecurityInfo", () => {
    const [P_OWNER, P_GROUP, P_DACL, P_SACL, P_SD] = [0, 4, 8, 12, 16].map(n => OUT + n) as [number, number, number, number, number];

    test("returns one self-relative descriptor and pointers into it", () => {
        expect(named("C:\\game", SE_FILE_OBJECT, OWNER | GROUP | DACL, P_OWNER, P_GROUP, P_DACL, P_SACL, P_SD)).toBe(0);
        const at = u32(P_SD);
        expect([mem[at], u16(at + 2)]).toEqual([1, 0x8004]);
        expect([4, 8, 12, 16].map(field => u32(at + field) && at + u32(at + field))).toEqual([P_OWNER, P_GROUP, P_SACL, P_DACL].map(u32));
        expect(sidAt(u32(P_OWNER))).toEqual(sidBytes(USER_SID));
        expect(u32(P_SACL)).toBe(0);
        const dacl = u32(P_DACL);
        expect([mem[dacl], u16(dacl + 4)]).toEqual([2, 3]);
        // The ACEs fill the ACL exactly.
        let ace = dacl + 8;
        for (let i = 0; i < 3; i++) ace += u16(ace + 2);
        expect(ace).toBe(dacl + u16(dacl + 2));
    });

    test("holds only the parts that were asked for", () => {
        expect(named("C:\\game\\a.txt", SE_FILE_OBJECT, DACL, 0, 0, P_DACL, 0, 0)).toBe(0);
        expect(u32(P_DACL)).not.toBe(0);
        put32(P_OWNER, 0xdeadbeef);
        expect(named("C:\\game\\a.txt", SE_FILE_OBJECT, GROUP, P_OWNER, P_GROUP, 0, 0, P_SD)).toBe(0);
        expect([u32(P_OWNER), u16(u32(P_SD) + 2)]).toEqual([0, 0x8000]);
    });

    test("the way a program asks whether it may write to its folder", () => {
        expect(named("C:\\game", SE_FILE_OBJECT, OWNER | GROUP | DACL, 0, 0, 0, 0, P_SD)).toBe(0);
        const descriptor = u32(P_SD);
        call("ImpersonateSelf", 2);
        call("OpenThreadToken", CURRENT_THREAD, 0xf01ff, 0, OUT);
        const token = u32(OUT);
        call("RevertToSelf");
        put32(OUT, 0x40000000);
        call("MapGenericMask", OUT, MAPPING);
        expect(check(descriptor, token, u32(OUT))).toEqual(allowed(FILE_WRITE));
    });

    test("registry keys go by their own root names", () => {
        const at = (name: string) => named(name, SE_REGISTRY_KEY, DACL, 0, 0, P_DACL, 0, P_SD);
        expect(at("CURRENT_USER\\Software")).toBe(0);
        expect(u32(u32(P_DACL) + 12)).toBe(0x000f003f);
        expect(at("MACHINE")).toBe(0);
        expect(at("CURRENT_USER\\Missing")).toBe(2);
        expect(at("HKEY_CURRENT_USER\\Software")).toBe(87);
    });

    test("errors are returned, not left as the last error", () => {
        expect(named("C:\\missing", SE_FILE_OBJECT, DACL, 0, 0, P_DACL, 0, P_SD)).toBe(2);
        expect(named("C:\\game", SE_FILE_OBJECT, DACL, 0, 0, 0, 0, 0)).toBe(87);
        expect(named("C:\\game", SE_FILE_OBJECT, OWNER, 0, 0, P_DACL, 0, 0)).toBe(87);
        expect(named("C:\\game", SE_FILE_OBJECT, SACL, 0, 0, 0, P_SACL, P_SD)).toBe(1314);
        expect(named("event", SE_KERNEL_OBJECT, DACL, 0, 0, P_DACL, 0, P_SD)).toBe(120);
        expect(call("GetNamedSecurityInfoA", 0, SE_FILE_OBJECT, DACL, 0, 0, P_DACL, 0, P_SD)).toBe(87);
        expect(lastError()).toBe(0);
    });

    test("the W form reads a wide name", () => {
        [..."C:\\game"].forEach((c, i) => view.setUint16(NAME + i * 2, c.charCodeAt(0), true));
        expect(call("GetNamedSecurityInfoW", NAME, SE_FILE_OBJECT, DACL, 0, 0, P_DACL, 0, P_SD)).toBe(0);
    });
});