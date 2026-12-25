/**
 * Access control lists, impersonation, AccessCheck and the security descriptors of named objects.
 *
 * The guest is one ordinary user, and the file system and the registry let him write everywhere.
 * The descriptors say the same: he owns every object and may do anything with it. AccessCheck
 * reads that, or whatever descriptor the program made itself, and gets its answer from the ACL.
 */

import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { ERROR_NO_SYSTEM_RESOURCES } from "../core/thunking/thunk-errors";
import { isValidAddress } from "../core/memory/address-guard";
import { Mem } from "../core/memory/mem-accessor";
import type { Thread } from "../core/scheduler/types";
import { System } from "../core/system";
import { readAnsiFromGuest, readWideFromGuest } from "./codepage-utils";
import { exports as memoryExports } from "./kernel32/memory";
import { PRIMARY_GROUP_SID, USER_SID, sid, sidBytes, tokenHasSid } from "./advapi32-token";

const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_CALL_NOT_IMPLEMENTED = 120;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_NOACCESS = 998;
const ERROR_NO_TOKEN = 1008;
const ERROR_REVISION_MISMATCH = 1306;
const ERROR_NO_IMPERSONATION_TOKEN = 1309;
const ERROR_PRIVILEGE_NOT_HELD = 1314;
const ERROR_INVALID_ACL = 1336;
const ERROR_INVALID_SID = 1337;
const ERROR_INVALID_SECURITY_DESCR = 1338;
const ERROR_ALLOTTED_SPACE_EXCEEDED = 1344;
const ERROR_BAD_IMPERSONATION_LEVEL = 1346;
const ERROR_CANT_OPEN_ANONYMOUS = 1347;
const ERROR_GENERIC_NOT_MAPPED = 1360;

const SECURITY_DESCRIPTOR_SIZE = 20;
const SE_DACL_PRESENT = 0x0004;
const SE_SELF_RELATIVE = 0x8000;

const ACL_HEADER_SIZE = 8;
const MIN_ACL_REVISION = 2;
const MAX_ACL_REVISION = 4;
const ACCESS_ALLOWED_ACE_TYPE = 0;
const ACCESS_DENIED_ACE_TYPE = 1;
const OBJECT_INHERIT_ACE = 1;
const CONTAINER_INHERIT_ACE = 2;
const INHERIT_ONLY_ACE = 8;

const READ_CONTROL = 0x00020000;
const WRITE_DAC = 0x00040000;
const ACCESS_SYSTEM_SECURITY = 0x01000000;
const MAXIMUM_ALLOWED = 0x02000000;
const GENERIC_BITS = 0xf0000000;
const FILE_ALL_ACCESS = 0x001f01ff;
const KEY_ALL_ACCESS = 0x000f003f;

const OWNER_SECURITY_INFORMATION = 1;
const GROUP_SECURITY_INFORMATION = 2;
const DACL_SECURITY_INFORMATION = 4;
const SACL_SECURITY_INFORMATION = 8;
const SE_FILE_OBJECT = 1;
const SE_REGISTRY_KEY = 4;

const SECURITY_ANONYMOUS = 0;
const SECURITY_DELEGATION = 3;
const PRIVILEGE_SET_SIZE = 20;

/** The token OpenProcessToken hands out: a primary one, so it is no kernel object of its own. */
export const PROCESS_TOKEN = 0x1acc;

interface ImpersonationToken { kind: "impersonation_token"; level: number }

/** The threads between ImpersonateSelf and RevertToSelf, with their level. */
// @transient(the program impersonates only itself, which changes no right; a restored thread has reverted)
const impersonating = new WeakMap<Thread, number>();

const scheduler = () => System.getInstance().scheduler;
const u16 = (at: number) => Mem.readUint16(at) ?? 0;
const u32 = (at: number) => (Mem.readUint32(at) ?? 0) >>> 0;

/** Length of a SID, once its header and then all of it are known to be readable. */
export function readableSidLength(mem: Uint8Array, address: number): number | undefined {
    if (!address || address + 8 > mem.length || !isValidAddress(mem, address, 8, "r")) return undefined;
    const length = 8 + mem[address + 1]! * 4;
    return address + length <= mem.length && isValidAddress(mem, address, length, "r") ? length : undefined;
}

/** The impersonation level of a token, or undefined for the process token and for no token. */
export function impersonationLevel(handle: number): number | undefined {
    const token = System.getInstance().resourceProvider.getKernelObject(handle) as Partial<ImpersonationToken> | null;
    return token?.kind === "impersonation_token" ? token.level : undefined;
}

const newToken = (level: number): number =>
    System.getInstance().resourceProvider.registerKernelObject({ kind: "impersonation_token", level } satisfies ImpersonationToken) >>> 0;

/** GENERIC_MAPPING: what the four generic rights mean for one kind of object. */
function mapGeneric(mask: number, mapping: number): number {
    let mapped = mask & ~GENERIC_BITS;
    if (mask & 0x80000000) mapped |= u32(mapping);
    if (mask & 0x40000000) mapped |= u32(mapping + 4);
    if (mask & 0x20000000) mapped |= u32(mapping + 8);
    if (mask & 0x10000000) mapped |= u32(mapping + 12);
    return mapped >>> 0;
}

/** The entries of an ACL and the first free byte behind them, or undefined for a broken one. */
function readAcl(mem: Uint8Array, acl: number): { aces: number[]; free: number; end: number } | undefined {
    if (!acl || !isValidAddress(mem, acl, ACL_HEADER_SIZE, "r")) return undefined;
    const revision = mem[acl]!, size = u16(acl + 2);
    if (revision < MIN_ACL_REVISION || revision > MAX_ACL_REVISION) return undefined;
    if (size < ACL_HEADER_SIZE || !isValidAddress(mem, acl, size, "r")) return undefined;
    const aces: number[] = [], end = acl + size;
    let free = acl + ACL_HEADER_SIZE;
    for (let i = u16(acl + 4); i > 0; i--) {
        const aceSize = free + 4 <= end ? u16(free + 2) : 0;
        if (aceSize < 4 || free + aceSize > end) return undefined;
        aces.push(free);
        free += aceSize;
    }
    return { aces, free, end };
}

/** Appends an ACE; returns the Win32 error. */
function addAce(mem: Uint8Array, type: number, acl: number, revision: number, mask: number, pSid: number): number {
    const sidSize = readableSidLength(mem, pSid);
    if (sidSize === undefined || mem[pSid] !== 1) return ERROR_INVALID_SID;
    if (revision > MAX_ACL_REVISION) return ERROR_REVISION_MISMATCH;
    const list = readAcl(mem, acl);
    if (!list || !isValidAddress(mem, acl, list.end - acl, "rw")) return ERROR_INVALID_ACL;
    const size = 8 + sidSize;
    if (list.free + size > list.end) return ERROR_ALLOTTED_SPACE_EXCEEDED;
    Mem.writeUint8(list.free, type);
    Mem.writeUint8(list.free + 1, 0);
    Mem.writeUint16(list.free + 2, size);
    Mem.writeUint32(list.free + 4, mask);
    mem.copyWithin(list.free + 8, pSid, pSid + sidSize);
    Mem.writeUint8(acl, Math.max(mem[acl]!, revision));
    Mem.writeUint16(acl + 4, list.aces.length + 1);
    return 0;
}

interface Descriptor { owner: number; group: number; /** 0: everybody may do everything. */ dacl: number }

/** An absolute descriptor holds pointers, a self-relative one offsets. */
function readDescriptor(mem: Uint8Array, at: number): Descriptor | undefined {
    if (!at || !isValidAddress(mem, at, SECURITY_DESCRIPTOR_SIZE, "r") || mem[at] !== 1) return undefined;
    const control = u16(at + 2);
    const part = (field: number) => {
        const value = u32(at + field);
        return value && control & SE_SELF_RELATIVE ? (at + value) >>> 0 : value;
    };
    return { owner: part(4), group: part(8), dacl: control & SE_DACL_PRESENT ? part(16) : 0 };
}

const inToken = (mem: Uint8Array, pSid: number): boolean => {
    const length = readableSidLength(mem, pSid);
    return length !== undefined && tokenHasSid(mem.subarray(pSid, pSid + length));
};

/** The rights the user gets of `desired`: all of them or 0. Undefined for a broken ACL. */
function grantedAccess(mem: Uint8Array, descriptor: Descriptor, desired: number, mapping: number): number | undefined {
    const wanted = desired & ~MAXIMUM_ALLOWED;
    if (!descriptor.dacl) return (desired & MAXIMUM_ALLOWED ? wanted | u32(mapping + 12) : wanted) >>> 0;
    const list = readAcl(mem, descriptor.dacl);
    if (!list) return undefined;
    // An owner may always read and change the DACL, or he could lock himself out for good.
    let granted = inToken(mem, descriptor.owner) ? READ_CONTROL | WRITE_DAC : 0;
    let denied = 0;
    for (const ace of list.aces) {
        const type = mem[ace]!;
        if (type !== ACCESS_ALLOWED_ACE_TYPE && type !== ACCESS_DENIED_ACE_TYPE) continue;
        if (mem[ace + 1]! & INHERIT_ONLY_ACE || !inToken(mem, ace + 8)) continue;
        const mask = mapGeneric(u32(ace + 4), mapping);
        // The first entry that speaks of a right decides it.
        if (type === ACCESS_DENIED_ACE_TYPE) denied |= mask & ~granted;
        else granted |= mask & ~denied;
    }
    if (wanted & ~granted) return 0;
    return (desired & MAXIMUM_ALLOWED ? granted : wanted) >>> 0;
}

const SYSTEM_SID = sid(5, 18);
const ADMINISTRATORS_SID = sid(5, 32, 544);

/** A self-relative SECURITY_DESCRIPTOR with the parts `info` asks for, and where each one starts. */
function describeObject(info: number, rights: number, aceFlags: number): { bytes: Uint8Array; owner: number; group: number; dacl: number } {
    const owner = sidBytes(USER_SID), group = sidBytes(PRIMARY_GROUP_SID);
    const sids = [SYSTEM_SID, ADMINISTRATORS_SID, USER_SID].map(sidBytes);
    const daclSize = sids.reduce((size, bytes) => size + 8 + bytes.length, ACL_HEADER_SIZE);
    const ownerAt = SECURITY_DESCRIPTOR_SIZE, groupAt = ownerAt + owner.length, daclAt = groupAt + group.length;
    const bytes = new Uint8Array(daclAt + daclSize), view = new DataView(bytes.buffer);
    const at = {
        owner: info & OWNER_SECURITY_INFORMATION ? ownerAt : 0,
        group: info & GROUP_SECURITY_INFORMATION ? groupAt : 0,
        dacl: info & DACL_SECURITY_INFORMATION ? daclAt : 0,
    };
    bytes[0] = 1;
    view.setUint16(2, SE_SELF_RELATIVE | (at.dacl ? SE_DACL_PRESENT : 0), true);
    view.setUint32(4, at.owner, true);
    view.setUint32(8, at.group, true);
    view.setUint32(16, at.dacl, true);
    bytes.set(owner, ownerAt);
    bytes.set(group, groupAt);
    bytes[daclAt] = MIN_ACL_REVISION;
    view.setUint16(daclAt + 2, daclSize, true);
    view.setUint16(daclAt + 4, sids.length, true);
    let ace = daclAt + ACL_HEADER_SIZE;
    for (const trustee of sids) {
        bytes[ace] = ACCESS_ALLOWED_ACE_TYPE;
        bytes[ace + 1] = aceFlags;
        view.setUint16(ace + 2, 8 + trustee.length, true);
        view.setUint32(ace + 4, rights, true);
        bytes.set(trustee, ace + 8);
        ace += 8 + trustee.length;
    }
    return { bytes, ...at };
}

const REGISTRY_ROOTS: Record<string, string> = { CLASSES_ROOT: "HKCR", CURRENT_USER: "HKCU", MACHINE: "HKLM", USERS: "HKU" };

/** The rights and the ACE flags of a named object, or the Win32 error that opening it gives. */
function openNamedObject(name: string, type: number): { rights: number; aceFlags: number } | number {
    if (type === SE_FILE_OBJECT) {
        const files = System.getInstance().fileSystem, path = files.resolvePath(name);
        if (files.directoryExists(path)) return { rights: FILE_ALL_ACCESS, aceFlags: OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE };
        return files.fileExists(path) ? { rights: FILE_ALL_ACCESS, aceFlags: 0 } : ERROR_FILE_NOT_FOUND;
    }
    if (type === SE_REGISTRY_KEY) {
        const split = name.indexOf("\\"), root = REGISTRY_ROOTS[(split < 0 ? name : name.slice(0, split)).toUpperCase()];
        if (!root) return ERROR_INVALID_PARAMETER;
        const key = split < 0 ? "" : name.slice(split + 1);
        if (key && !System.getInstance().registry.open(root, key)) return ERROR_FILE_NOT_FOUND;
        return { rights: KEY_ALL_ACCESS, aceFlags: CONTAINER_INHERIT_ACE };
    }
    return ERROR_CALL_NOT_IMPLEMENTED;
}

export function createSecurityExports(): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    const answer = (error: number, stackCleanup: number) => {
        if (error) scheduler().setLastError(error);
        return { value: error ? 0 : 1, stackCleanup };
    };

    // BOOL InitializeAcl(PACL pAcl, DWORD nAclLength, DWORD dwAclRevision)
    exports["InitializeAcl"] = (_ctx, mem, args) => {
        const acl = args[0] >>> 0, length = args[1] >>> 0, revision = args[2] >>> 0;
        if (length < ACL_HEADER_SIZE) return answer(ERROR_INSUFFICIENT_BUFFER, 12);
        if (revision < MIN_ACL_REVISION || revision > MAX_ACL_REVISION || length > 0xffff
            || !acl || !isValidAddress(mem, acl, length, "rw")) return answer(ERROR_INVALID_PARAMETER, 12);
        Mem.writeBytes(acl, Uint8Array.of(revision, 0, length & 0xff, length >>> 8, 0, 0, 0, 0));
        return answer(0, 12);
    };

    // BOOL AddAccessAllowedAce(PACL pAcl, DWORD dwAceRevision, DWORD AccessMask, PSID pSid)
    exports["AddAccessAllowedAce"] = (_ctx, mem, args) =>
        answer(addAce(mem, ACCESS_ALLOWED_ACE_TYPE, args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, args[3] >>> 0), 16);
    exports["AddAccessDeniedAce"] = (_ctx, mem, args) =>
        answer(addAce(mem, ACCESS_DENIED_ACE_TYPE, args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, args[3] >>> 0), 16);

    // BOOL CheckTokenMembership(HANDLE TokenHandle, PSID SidToCheck, PBOOL IsMember)
    exports["CheckTokenMembership"] = (_ctx, mem, args) => {
        const pSid = args[1] >>> 0, pIsMember = args[2] >>> 0;
        if (readableSidLength(mem, pSid) === undefined || !pIsMember || !Mem.writeUint32(pIsMember, inToken(mem, pSid) ? 1 : 0)) {
            return answer(ERROR_INVALID_PARAMETER, 12);
        }
        return answer(0, 12);
    };

    // VOID MapGenericMask(PDWORD AccessMask, PGENERIC_MAPPING GenericMapping)
    exports["MapGenericMask"] = (_ctx, _mem, args) => {
        const pMask = args[0] >>> 0, mask = Mem.readUint32(pMask);
        if (mask !== null) Mem.writeUint32(pMask, mapGeneric(mask, args[1] >>> 0));
        return 0;
    };

    // BOOL ImpersonateSelf(SECURITY_IMPERSONATION_LEVEL): the thread gets a token of its own.
    exports["ImpersonateSelf"] = (_ctx, _mem, args) => {
        const level = args[0] >>> 0;
        if (level > SECURITY_DELEGATION) return answer(ERROR_INVALID_PARAMETER, 4);
        const thread = scheduler().getCurrentThread();
        if (thread) impersonating.set(thread, level);
        return answer(0, 4);
    };

    exports["RevertToSelf"] = () => {
        const thread = scheduler().getCurrentThread();
        if (thread) impersonating.delete(thread);
        return 1;
    };

    // BOOL OpenThreadToken(HANDLE ThreadHandle, DWORD DesiredAccess, BOOL OpenAsSelf, PHANDLE TokenHandle)
    // A thread has a token only while it impersonates. ERROR_NO_TOKEN is what sends a caller to
    // OpenProcessToken, so handing out the process token here would look like impersonation.
    exports["OpenThreadToken"] = (_ctx, _mem, args) => {
        const thread = scheduler().threadFromHandle(args[0] >>> 0), pTokenHandle = args[3] >>> 0;
        if (pTokenHandle) Mem.writeUint32(pTokenHandle, 0);
        const level = thread ? impersonating.get(thread) : undefined;
        if (level === undefined) return answer(ERROR_NO_TOKEN, 16);
        if (level === SECURITY_ANONYMOUS) return answer(ERROR_CANT_OPEN_ANONYMOUS, 16);
        if (!pTokenHandle) return answer(ERROR_NOACCESS, 16);
        const token = newToken(level);
        Mem.writeUint32(pTokenHandle, token);
        return answer(token ? 0 : ERROR_NO_SYSTEM_RESOURCES, 16);
    };

    // BOOL DuplicateToken(HANDLE, SECURITY_IMPERSONATION_LEVEL, PHANDLE): always an impersonation token.
    exports["DuplicateToken"] = (_ctx, _mem, args) => {
        const source = args[0] >>> 0, level = args[1] >>> 0, pDuplicate = args[2] >>> 0;
        const sourceLevel = source === PROCESS_TOKEN ? SECURITY_DELEGATION : impersonationLevel(source);
        if (sourceLevel === undefined) return answer(ERROR_INVALID_HANDLE, 12);
        if (level > SECURITY_DELEGATION || !pDuplicate) return answer(ERROR_INVALID_PARAMETER, 12);
        if (level > sourceLevel) return answer(ERROR_BAD_IMPERSONATION_LEVEL, 12);
        const token = newToken(level);
        Mem.writeUint32(pDuplicate, token);
        return answer(token ? 0 : ERROR_NO_SYSTEM_RESOURCES, 12);
    };

    // BOOL AccessCheck(PSECURITY_DESCRIPTOR, HANDLE ClientToken, DWORD DesiredAccess, PGENERIC_MAPPING,
    //   PPRIVILEGE_SET, LPDWORD PrivilegeSetLength, LPDWORD GrantedAccess, LPBOOL AccessStatus)
    // FALSE means that the check could not be made; "no" is TRUE with *AccessStatus = FALSE.
    exports["AccessCheck"] = (_ctx, mem, args) => {
        const desired = args[2] >>> 0, token = args[1] >>> 0, mapping = args[3] >>> 0;
        const pPrivileges = args[4] >>> 0, pPrivilegesSize = args[5] >>> 0, pGranted = args[6] >>> 0, pStatus = args[7] >>> 0;
        const writable = (at: number, size: number) => at !== 0 && isValidAddress(mem, at, size, "rw");
        const fail = (error: number) => answer(error, 32);

        if (!mapping || !isValidAddress(mem, mapping, 16, "r") || !writable(pPrivilegesSize, 4)
            || !writable(pGranted, 4) || !writable(pStatus, 4)) return fail(ERROR_NOACCESS);
        const privilegesSize = u32(pPrivilegesSize);
        if (privilegesSize && !writable(pPrivileges, Math.min(privilegesSize, PRIVILEGE_SET_SIZE))) return fail(ERROR_NOACCESS);
        if (desired & GENERIC_BITS) return fail(ERROR_GENERIC_NOT_MAPPED);
        if (token === PROCESS_TOKEN) return fail(ERROR_NO_IMPERSONATION_TOKEN);
        const level = impersonationLevel(token);
        if (level === undefined) return fail(ERROR_INVALID_HANDLE);
        if (level === SECURITY_ANONYMOUS) return fail(ERROR_BAD_IMPERSONATION_LEVEL);
        if (privilegesSize < PRIVILEGE_SET_SIZE) {
            Mem.writeUint32(pPrivilegesSize, PRIVILEGE_SET_SIZE);
            return fail(ERROR_INSUFFICIENT_BUFFER);
        }
        const descriptor = readDescriptor(mem, args[0] >>> 0);
        if (!descriptor?.owner || !descriptor.group) return fail(ERROR_INVALID_SECURITY_DESCR);

        // Only SeSecurityPrivilege opens the audit list, and an ordinary user does not hold it.
        const needsPrivilege = (desired & ACCESS_SYSTEM_SECURITY) !== 0;
        const granted = needsPrivilege ? 0 : grantedAccess(mem, descriptor, desired, mapping);
        if (granted === undefined) return fail(ERROR_INVALID_ACL);
        Mem.writeUint32(pPrivileges, 0); // no privilege was used
        Mem.writeUint32(pPrivileges + 4, 0);
        Mem.writeUint32(pGranted, granted);
        Mem.writeUint32(pStatus, granted ? 1 : 0);
        if (!granted) scheduler().setLastError(needsPrivilege ? ERROR_PRIVILEGE_NOT_HELD : ERROR_ACCESS_DENIED);
        return { value: 1, stackCleanup: 32 };
    };

    // DWORD GetNamedSecurityInfo(LPTSTR pObjectName, SE_OBJECT_TYPE, SECURITY_INFORMATION, PSID *ppsidOwner,
    //   PSID *ppsidGroup, PACL *ppDacl, PACL *ppSacl, PSECURITY_DESCRIPTOR *ppSecurityDescriptor)
    // The parts are pointers into one LocalAlloc block, which the caller frees through the descriptor.
    const getNamedSecurityInfo = (wide: boolean): ThunkImplementation => (ctx, mem, args) => {
        const info = args[2] >>> 0, pOwner = args[3] >>> 0, pGroup = args[4] >>> 0, pDacl = args[5] >>> 0;
        const pSacl = args[6] >>> 0, pDescriptor = args[7] >>> 0;
        const fail = (value: number) => ({ value, stackCleanup: 32 });
        const nowhere = (bit: number, pointer: number) => (info & bit) !== 0 && !pointer;
        if (!args[0] || !pDescriptor && (nowhere(OWNER_SECURITY_INFORMATION, pOwner) || nowhere(GROUP_SECURITY_INFORMATION, pGroup)
            || nowhere(DACL_SECURITY_INFORMATION, pDacl) || nowhere(SACL_SECURITY_INFORMATION, pSacl))) return fail(ERROR_INVALID_PARAMETER);
        const object = openNamedObject((wide ? readWideFromGuest : readAnsiFromGuest)(mem, args[0] >>> 0), args[1] >>> 0);
        if (typeof object === "number") return fail(object);
        if (info & SACL_SECURITY_INFORMATION) return fail(ERROR_PRIVILEGE_NOT_HELD);

        const { bytes, ...at } = describeObject(info, object.rights, object.aceFlags);
        const block = (memoryExports["LocalAlloc"]!(ctx, mem, [0, bytes.length]) as number) >>> 0;
        if (!block || Mem.writeBytes(block, bytes) !== bytes.length) return fail(ERROR_NOT_ENOUGH_MEMORY);
        const part = (pointer: number, offset: number) => { if (pointer) Mem.writeUint32(pointer, offset ? block + offset : 0); };
        part(pOwner, at.owner);
        part(pGroup, at.group);
        part(pDacl, at.dacl);
        part(pSacl, 0);
        if (pDescriptor) Mem.writeUint32(pDescriptor, block);
        return { value: 0, stackCleanup: 32 };
    };
    exports["GetNamedSecurityInfoA"] = getNamedSecurityInfo(false);
    exports["GetNamedSecurityInfoW"] = getNamedSecurityInfo(true);

    return exports;
}