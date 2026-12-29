/**
 * GOG Galaxy SDK entry points.
 *
 * A GOG build ships `Galaxy.dll` in its app directory — the SAME basename as Unreal's
 * Galaxy audio DLL that the rest of this module emulates. Two unrelated libraries, one
 * import-table name, so one HLE module has to answer for both; the export sets are
 * disjoint, which is what keeps them apart.
 *
 * What we recreate is a Galaxy SDK that constructs locally and does nothing online: it
 * hands back real interfaces whose methods are no-ops. Returning NULL instead is what a
 * real Galaxy.dll does not do once the SDK is up — the factory generation's getters THROW
 * rather than answer NULL — so callers dereference the result unchecked, and a NULL there
 * is an access violation rather than a graceful decline.
 *
 * THE VTABLE LAYOUT IS THE CONTRACT — see d3dx9/effects.ts for the same rule. A guest
 * calls slot N with the arity the real interface declares; an invented order answers with
 * a method of a different arg count and the RET N mismatch walks the caller's ESP off its
 * own frame, faulting in code with no connection to Galaxy. These are plain C++ interfaces,
 * NOT COM: MSVC compiles them __thiscall, so `this` rides in ECX and is NOT pushed. The
 * counts below are PUSHED arguments only — do not copy the COM tables, whose counts
 * include a pushed `this`.
 *
 * PROVENANCE — every layout below is transcribed from the shipped binaries, not from a
 * header or from memory:
 *   - `GalaxyFactory::CreateInstance` (Galaxy.dll, 0x1002b990) returns the object built at
 *     0x10011600, whose constructor stores vftable 0x102e97a0. Its MSVC RTTI complete-object
 *     locator names it `.?AVGalaxyTranslator@galaxy@@`, the concrete `galaxy::api::IGalaxy`.
 *     That vftable has exactly 14 entries; each slot's PUSHED-ARG COUNT is the `RET imm16`
 *     of the function it points at (all agree across every return site in the body).
 *   - Sub-interface identity comes from the field each getter returns: the translator's
 *     constructors store `UserTranslator` at +0x2c, `FriendsTranslator` at +0x30,
 *     `MatchmakingTranslator` at +0x34, `NetworkingTranslator` at +0x38 and +0x3c, and
 *     `StatsTranslator` at +0x40 (call sites 0x10013b20/b5c/b95/bd0/c0e/c41), and the six
 *     getters read those fields in that order.
 *   - `GetErrorManager` (0x1002bcc0) constructs a 12-byte object with vftable 0x102eb6c0 =
 *     `.?AVTranslatorErrorManager@galaxy@@`, 2 slots. `ResetInstance` (0x1002bd30) calls
 *     IGalaxy slot 0 with a pushed 1 — MSVC's scalar deleting destructor, hence arity 1.
 *   - `IListenerRegistrar` is not in Galaxy.dll: slots 10/11 call a function pointer
 *     resolved out of GalaxyPeer.dll. Its implementation there is
 *     `gog::GenericListenerRegistrar<galaxy::api::IGalaxyListener,0,0x16>` (vftable
 *     0x1055048c), 3 slots — destructor, then Register/Unregister with two pushed args each.
 *   - Cross-checked against what the title actually calls (w2.exe, base 0x400000): slot 1
 *     with three pushed args (0x441dc6), slot 4 then IUser slot 3 with none — "GOG: Signing
 *     In..." (0x442a2b), slot 10 then IListenerRegistrar slot 1 with two (twelve sites,
 *     0x443da6..0x444e5d), slot 12 with none in the per-frame pump (0x441e90).
 *
 * THE FACTORY GENERATION CHANGES TOO. The layouts above are those of a DLL of the first
 * releases; 1.100.2 (DOOM 3 BFG Edition, image base 0x10000000) is measured apart:
 *   - `GalaxyTranslator` vftable 0x103608bc has 19 slots. `Init(const InitOptions&)` is new at
 *     slot 1, so the overload with four arguments moved from slot 2 to 3, and slot 2 takes three:
 *     a stub that pops four there leaves the caller's stack one word off.
 *   - Init (0x10043280) stores the interfaces to the fields that slots 5..14 read: User +0x30,
 *     Friends, Matchmaking, Networking twice, Stats, Utils, Apps, Storage, CustomNetworking
 *     +0x54. Slot 15 logs "GetListenerRegistrar"; 16 is the registrar of the game server.
 *   - Without the Galaxy client Init takes the DLL's own offline classes (`DummyUser`,
 *     `DummyFriends`, … built at 0x1004398a..0x10043c11). Their tables have the arities of the
 *     online ones, and their bodies are what our slots answer: 0, -1, "", 0.0 or a zeroed struct.
 *   - `DummyUser` slots 3..8 are the sign-in requests: each posts a call of IAuthListener slot 2
 *     (0x10004bfb) with 6, GALAXY_NOT_INITIALIZED, for the listeners of type 7.
 *   - Cross-checked against the caller (GalaxyWrp.dll, base 0x10000000): IGalaxy slot 2 with
 *     three pushed args (0x1000eb6b), IUser slot 6 with one (0x1000eb97), IMatchmaking slot 6
 *     with two (0x1000dde7), INetworking slot 2 with five (0x1000df39, 0x1000e107), IStats slot
 *     25 with four (0x1000db78), IListenerRegistrar slots 1 and 2 with two (0x10009dbf, 0x1000b0a1).
 *   - 1.104.2 (Deponia) has the same tables, and two more slots at the end of IUtils (0x103518e8).
 * The DLLs of 2015 have no version resource; the link date in their PE header tells them apart.
 * That of Blackwell Legacy (2015-12-08) shares IGalaxy and INetworking with the first one (2015-06-03).
 *
 * TWO SDK GENERATIONS, TWO SETS OF LAYOUTS. A later SDK drops `GalaxyFactory` for
 * namespace-level free functions (`galaxy::api::Init/User/Apps/Stats/Utils/…`). Its
 * interfaces are NOT the factory generation's with methods appended — `IUser` agrees for
 * three slots and then diverges — so the layouts below are kept apart rather than shared.
 * Provenance for that generation (Galaxy.dll of The Bard's Tale ARPG, GOG build
 * 1207659164, 32-bit, image base 0x10000000):
 *   - Each getter is `mov eax,[singleton]; test eax,eax; je -> xor eax,eax; add eax,0x34`
 *     (`User` 0x100bfe50, `Stats` 0x100be8f0, `Utils` 0x100bfe70, `Apps` 0x100bd030), so
 *     the interface is a base subobject at +0x34 of a facade object, and it answers NULL
 *     while that singleton is absent — unlike the factory generation's throwing getters.
 *   - The singletons are constructed at 0x100bd8a0.. and stored to 0x10a9c868 (User),
 *     0x10a9c87c (Stats), 0x10a9c880 (Utils), 0x10a9c888 (Apps); their constructors store
 *     the +0x34 vftable directly (0x100e1c2f, 0x1010814f, 0x10113f7f, 0x1011e3f6), which
 *     is what ties each singleton to the RTTI-named class whose table is transcribed
 *     below. Teardown (0x100bd148..) calls slot 0 with a pushed 1 and NULLs the global,
 *     so after `Shutdown` the getters answer NULL again.
 *   - `Init` (0x100bd4e0) reads its by-reference argument at +0x00, +0x0c, +0x10, +0x14,
 *     +0x18 and +0x1c (word) — the extent validated at our boundary.
 *   - Per-slot PUSHED-ARG COUNT is the `RET imm16`, measured with `re vtable`, which
 *     follows control flow: MSVC lays the `__unwind$`/`__catch$` funclets inside the same
 *     address range and a funclet ends in a bare `ret`, so a linear read of these bodies
 *     answers `0` for methods that clean up arguments.
 *   - Cross-checked against what the title actually calls (The Bard's Tale.exe, base
 *     0x400000): IUser slot 7 with two pushed args (0x597f58, 0x597fb3, 0x598023,
 *     0x735113), IApps slot 3 with two (0x735180), IStats slots 8 and 9 with one each
 *     (0x73555d), IUtils slot 6 with none, tail-jumped straight after the per-frame
 *     `ProcessData` (0x735010). Every one of those getters' results is dereferenced
 *     without a NULL test. `Init` is handed a 0x30-byte local whose fields it fills to
 *     +0x1b (0x7350b0), which is the caller-side half of the extent below.
 *   - RETURN KIND per slot is the instruction that last defines EAX on the reachable
 *     return paths: a write to AL is a bool, a leftover from the epilogue's `std::string`
 *     destructor (0x1000738d) is a void, an immediate is an enum, and a load of a cached
 *     `c_str()` is a `const char*`. `IApps::GetCurrentGameLanguage` (0x1011e680) and
 *     `GetCurrentGameLanguageCode` (0x1011ea20) additionally carry the DLL's own defaults
 *     as literals — 0x1089b590 "english" and 0x1089b5d8 "en-US" — which is where the
 *     values in the table come from. `IUser::GetGalaxyID` (0x1013ea40) reads `[ebp+8]`
 *     into ESI and returns it: a struct-by-value, so its one pushed argument is the
 *     hidden buffer, not a parameter.
 *
 * THE FACADE CHANGES BETWEEN RELEASES of that generation, too: `IUser` and `IApps` lose and
 * gain slots in the middle, so one table cannot serve two DLLs, not even two builds of one
 * minor version. Three are measured — 1.152.6 (The Bard's Tale, above), 1.152.1 (The Dark Eye:
 * Chains of Satinav) and 1.139.2 (Batman: Arkham Asylum GOTY, GOG build 1482504285; image base
 * 0x10000000) — and the FileVersion of the DLL the bundle ships picks one, see
 * `selectGogGalaxyRelease`. For 1.139.2:
 *   - `User`, `Friends`, `Apps` and `Stats` are the same NULL-checked read of a singleton.
 *     `ListenerRegistrar` (0x100842c0) is not: it constructs a function-local static on
 *     first use, so it answers an object before `Init` and after `Shutdown` as well.
 *   - Slots the DLL does not name are named after the 1.152.6 slot with the same arity and
 *     return kind at the same place in the order.
 *   - `IFriends::SetRichPresence` (0x100c2180) ends in `ret 0xc`; its other `ret` is a funclet.
 *   - Cross-checked against the only caller, the title's Steam bridge (common.dll, base
 *     0x10000000): IUser slot 6 with two pushed args (0x1000355a), IApps slot 2 with two
 *     (0x10001147), IFriends slot 5 with none (0x1001114c), IListenerRegistrar slots 1 and 2
 *     with two (0x100032f2, 0x1000785c), IStats slots 1, 7, 8, 9 and 10 (0x10012754,
 *     0x10012900, 0x100129eb, 0x10012aab, 0x10012e14).
 *
 * SIGNING IN IS ANSWERED FROM ProcessData. Every `SignIn*` is a request; without the Galaxy
 * client the SDK reports OnAuthFailure(GALAXY_SERVICE_NOT_AVAILABLE) to the IAuthListener
 * passed with the call and to those registered for type 7, and titles wait for it: the
 * bridge above blocks a thread in a ProcessData loop until its listener has run (0x100038a1).
 * IAuthListener is a vtable of [destructor, OnAuthSuccess(), OnAuthFailure(reason),
 * OnAuthLost()], read from that listener (0x10056024: bodies ending in ret, ret 4, ret).
 *
 * KNOWN GAP: the other requests (stats, leaderboards, friends, tickets) get no answer. The
 * measured titles do not send them once signing in has failed.
 *
 * KNOWN GAP: `Init` reports success and the slots clear the error. The offline classes of
 * 1.100.2 leave an error behind every call, and their storage keeps files on the disk.
 *
 * The translators of 2015 catch every exception and then return what they put into the result
 * at their start: "", 0, -1 or the caller's buffer. That is what the slots of those tables answer.
 */

import { Process } from '../../core/process';
import { Logger, LogCategory } from '../../core/logger';
import { GOG_GALAXY_API_EXPORTS, GOG_GALAXY_EXPORTS } from './gog-exports';
import type { PeFileVersion } from '../../core/pe-version';
import { isValidAddress } from '../../core/memory/address-guard';
import { Mem } from '../../core/memory/mem-accessor';
import { ThunkImplementation, ThunkResult } from '../../core/thunking/thunk-dispatcher';
import { createVTablesFromDescriptor, VTableInfo } from '../../api/adapters/module-adapter';
import { InterfaceDescriptor, ModuleDescriptor } from '../../api/types';
import { createComObject } from '../d3d9/shared-state';
import { fpuPush } from '../../core/fpu-helper';
import { returnInt64 } from '../crt-int64';

/**
 * `galaxy::api::InitOptions` — the by-reference argument of `Init`. Not a layout we
 * claim to know field by field: this is the extent Galaxy.dll's own `Init` dereferences
 * (highest touched member is a word at +0x1c), rounded to the struct's pointer alignment.
 */
export const GOG_GALAXY_INIT_OPTIONS_SIZE = 0x20;

function method(name: string, argCount: number) {
    return {
        name,
        params: Array.from({ length: argCount }, (_, i) => ({ name: `arg${i}`, type: 'u32' as const })),
        returnType: 'u32' as const,
        callingConvention: 'stdcall' as const,
    };
}

/**
 * A sub-interface we only know STRUCTURALLY: slot count and per-slot pushed-arg count,
 * read off the shipped vtable. Slot 0 is MSVC's scalar deleting destructor everywhere.
 * The names are positional because nothing in the binaries names them; the arity is what
 * keeps the guest's stack intact, and that is measured.
 */
function iface(name: string, argCounts: readonly number[]): InterfaceDescriptor {
    return {
        name,
        methods: argCounts.map((n, i) =>
            method(i === 0 ? 'Destructor' : `Slot${i}`, n)),
    };
}

/**
 * WHAT A SLOT LEAVES IN EAX is part of the contract, alongside the arity.
 *
 * Answering 0 is only safe where the real method returns void, a bool or an integer. A
 * slot that returns a POINTER answers a value the guest dereferences, and the SDK's own
 * `const char*` getters never return NULL — they return an empty string when nothing is
 * set, which is why callers `strcmp` the result with no NULL test (The Bard's Tale does
 * exactly that on `IApps::GetCurrentGameLanguage`). That is the same hazard the factory
 * getters have, one level deeper.
 *
 * `str` is a `const char*`; the text is the DLL's own default where it has one, else "".
 * `sret` is a struct returned BY VALUE: MSVC pushes a hidden buffer as the first argument
 * and the callee returns THAT pointer in EAX, so the slot must hand `args[0]` back.
 */
type SlotReturn =
    | { readonly kind: 'str'; readonly text: string }
    | { readonly kind: 'sret'; readonly bytes: number }
    | { readonly kind: 'value'; readonly value: number }
    /** A 64-bit zero in EDX:EAX. */
    | { readonly kind: 'int64' }
    /** 0.0 in ST0, which the caller pops. */
    | { readonly kind: 'float' };

const str = (text: string): SlotReturn => ({ kind: 'str', text });
const sret = (bytes: number): SlotReturn => ({ kind: 'sret', bytes });

/** args, the name the shipped facade logs for itself, and the return kind when 0 is wrong. */
type SlotSpec = readonly [args: number, name: string, returns?: SlotReturn | undefined];

/** `${interface}_${method}` -> the value the slot must answer. */
const slotReturns = new Map<string, SlotReturn>();

/**
 * A facade interface: every slot named by the shipped DLL and measured for BOTH arity and
 * return kind. Unlike `iface` above, nothing here is positional guesswork.
 */
function facadeIface(name: string, slots: readonly SlotSpec[]): InterfaceDescriptor {
    for (const [, methodName, returns] of slots) {
        if (returns) slotReturns.set(`${name}_${methodName}`, returns);
    }
    return { name, methods: slots.map(([args, methodName]) => method(methodName, args)) };
}

const GALAXY_ID = sret(8), EMPTY = str(''), INT64: SlotReturn = { kind: 'int64' };

/** galaxy::api::IUser — UserTranslator vftable 0x102eb250, 13 slots. Slot 2 is GetGalaxyID in every release. */
const IUser = offlineIface('IUser', [1, 0, 1, 0, 3, 2, 0, 1, 2, 0, 5, 1, 0], { 2: GALAXY_ID });
/** galaxy::api::IFriends — FriendsTranslator vftable 0x102e9380, 9 slots. */
const IFriends = offlineIface('IFriends', [1, 0, 2, 3, 2, 2, 1, 0, 1], { 1: EMPTY, 2: EMPTY, 3: EMPTY });
/** galaxy::api::IMatchmaking — MatchmakingTranslator vftable 0x102e9bd4, 26 slots. */
const MATCHMAKING_2015_ANSWERS = { 6: GALAXY_ID, 11: GALAXY_ID, 13: EMPTY, 18: EMPTY, 23: GALAXY_ID };
const IMatchmaking = offlineIface('IMatchmaking', [
    1, 2, 0, 3, 3, 2, 2, 2, 2, 2, 2, 4, 2, 3, 4, 2, 7, 3, 5, 4, 4, 9, 3, 3, 4, 6,
], MATCHMAKING_2015_ANSWERS);
/** galaxy::api::INetworking — NetworkingTranslator vftable 0x102ea668, 7 slots. */
const INetworking = offlineIface('INetworking', [1, 6, 5, 2, 5, 1, 2], { 6: { kind: 'value', value: -1 } });
/** galaxy::api::IStats — StatsTranslator vftable 0x102ea944, 24 slots. */
const STATS_2015_ANSWERS: Readonly<Record<number, SlotReturn>> = { 3: { kind: 'float' }, 12: EMPTY, 13: EMPTY, 16: EMPTY };
const IStats = offlineIface('IStats', [
    1, 2, 3, 3, 2, 2, 4, 5, 1, 1, 0, 0, 1, 1, 1, 0, 1, 1, 1, 3, 5, 3, 4, 3,
], STATS_2015_ANSWERS);
/** The interfaces of the DLL linked in December 2015: vftables 0x1033247c, 0x1032fa7c, 0x1033083c and 0x1033170c. */
const IUserDec2015 = offlineIface('IUserDec2015', [1, 0, 1, 1, 0, 3, 2, 0, 1, 2, 0, 5, 1, 0, 2, 3, 0, 1, 3, 2],
    { 2: GALAXY_ID, 8: EMPTY, 16: EMPTY });
const IFriendsDec2015 = offlineIface('IFriendsDec2015', [1, 0, 2, 2, 3, 0, 0, 2, 2, 1, 0, 1, 2, 4, 5],
    { 1: EMPTY, 3: EMPTY, 4: EMPTY, 7: GALAXY_ID });
const IMatchmakingDec2015 = offlineIface('IMatchmakingDec2015', [
    1, 2, 0, 3, 3, 2, 2, 2, 2, 2, 2, 4, 2, 3, 4, 2, 7, 3, 5, 4, 4, 9, 3, 3, 4, 6, 5, 7,
], MATCHMAKING_2015_ANSWERS);
const IStatsDec2015 = offlineIface('IStatsDec2015', [
    1, 2, 3, 3, 2, 2, 4, 5, 1, 1, 0, 0, 1, 1, 1, 0, 1, 3, 1, 1, 3, 5, 3, 4, 7, 3, 5, 1, 1, 4, 3, 3,
], STATS_2015_ANSWERS);
/**
 * galaxy::api::IListenerRegistrar — GalaxyPeer.dll vftable 0x1055048c, 3 slots.
 * Slot 1 Register(ListenerType, IGalaxyListener*) / slot 2 Unregister, two pushed args
 * each. This is the ONE sub-interface the title calls into, twelve times at start-up.
 */
const IListenerRegistrar = facadeIface('IListenerRegistrar', [
    [1, 'Destructor'],
    [2, 'Register'],
    [2, 'Unregister'],
]);

/**
 * IGalaxy slots 11 has no identified interface — it reads a second GalaxyPeer function
 * pointer (+0x50) that this build never exercises. It still has to answer with an OBJECT,
 * not 0, for the same reason every other getter does, so it gets a deliberately minimal
 * one: a destructor plus a few zero-arg slots. Anything we invent past that would be a
 * guess with a stack cost, which is exactly what this file exists to stop.
 */
const IGalaxyUnknown = iface('IGalaxyUnknown', [1, 0, 0, 0, 0, 0, 0, 0]);

/**
 * galaxy::api::IErrorManager — TranslatorErrorManager vftable 0x102eb6c0, 2 slots.
 * Slot 1 GetError() -> const IError* — non-NULL means "the last call failed".
 */
const IErrorManager: InterfaceDescriptor = {
    name: 'IErrorManager',
    methods: [method('Destructor', 1), method('GetError', 0)],
};

/**
 * galaxy::api::IError — TranslatorRuntimeError vftable 0x102e934c, 5 slots (the
 * UnauthorizedAccess/InvalidArgument/InvalidState translators all have the same shape).
 * Slot 1 loads the address of the class name, slot 2 the text of the exception, slot 3 the
 * number of the type (InvalidArgument 1, InvalidState 2, Runtime 3); slot 4 is unidentified.
 */
const IError: InterfaceDescriptor = {
    name: 'IError',
    methods: [
        method('Destructor', 1),
        method('GetName', 0),
        method('GetMsg', 0),
        method('GetType', 0),
        method('Slot4', 2),
    ],
};
/** The free-function generation's IError — GalaxyRuntimeError vftable 0x1089556c, the same in 1.139.2 and 1.152.1. */
const IErrorFacade: InterfaceDescriptor = {
    name: 'IErrorFacade',
    methods: [...IError.methods.slice(0, 4), method('Slot4', 3), method('Slot5', 2)],
};

/**
 * galaxy::api::IGalaxy — GalaxyTranslator vftable 0x102e97a0, 14 slots, in this order.
 * Slots 4..11 are getters that return a sub-interface pointer; 12 is the per-frame pump;
 * 13 forwards to the error manager. Slot 8 is a SECOND NetworkingTranslator (a larger
 * allocation than slot 7's), so it is a distinct networking interface of the same shape —
 * named positionally rather than guessed at.
 */
const IGalaxy: InterfaceDescriptor = {
    name: 'IGalaxy',
    methods: [
        method('Destructor', 1),
        method('Init', 3),
        method('InitOverload', 4),
        method('Shutdown', 0),
        method('GetUser', 0),
        method('GetFriends', 0),
        method('GetMatchmaking', 0),
        method('GetNetworking', 0),
        method('GetNetworking2', 0),
        method('GetStats', 0),
        method('GetListenerRegistrar', 0),
        method('GetUnknown11', 0),
        method('ProcessData', 0),
        method('GetError', 0),
    ],
};

/** The same table in the DLL of December 2015, whose getters hand out other interfaces. */
const IGalaxyDec2015: InterfaceDescriptor = { ...IGalaxy, name: 'IGalaxyDec2015' };

/** An interface with positional names: the arities of its vftable and the answers of the DLL's offline class. */
function offlineIface(name: string, args: readonly number[], returns: Readonly<Record<number, SlotReturn>> = {},
    names: Readonly<Record<number, string>> = {}): InterfaceDescriptor {
    return facadeIface(name, args.map((n, i) => [n, i === 0 ? 'Destructor' : names[i] ?? `Slot${i}`, returns[i]] as const));
}

/** DummyUser vftable 0x1035e5ec. */
const IUser1100 = offlineIface('IUser1100', [1, 0, 1, 1, 1, 4, 1, 3, 2, 2, 3, 5, 2, 2, 7, 1, 0, 2, 3, 0, 0, 2, 1],
    { 2: GALAXY_ID, 10: EMPTY, 19: INT64, 20: EMPTY },
    { 3: 'SignIn3', 4: 'SignIn4', 5: 'SignIn5', 6: 'SignIn6', 7: 'SignIn7', 8: 'SignIn8' });
/** DummyFriends vftable 0x1035dd54. */
const IFriends1100 = offlineIface('IFriends1100', [
    1, 3, 0, 2, 0, 2, 4, 2, 3, 5, 3, 5, 3, 0, 2, 0, 2, 2, 1, 0, 2, 3, 5, 2, 7, 1, 3,
], { 2: EMPTY, 5: EMPTY, 8: EMPTY, 16: GALAXY_ID, 21: EMPTY });
/** DummyMatchmaking vftable 0x1035de9c. */
const IMatchmaking1100 = offlineIface('IMatchmaking1100', [
    1, 4, 1, 3, 3, 2, 2, 2, 2, 3, 2, 2, 4, 3, 2, 3, 2, 2, 3, 5, 4, 2, 7, 3, 5, 7, 4, 4, 9, 3, 3, 4, 6,
], { 6: GALAXY_ID, 12: GALAXY_ID, 18: EMPTY, 24: EMPTY, 30: GALAXY_ID });
/** DummyNetworking vftable 0x1035df80. */
const INetworking1100 = offlineIface('INetworking1100', [1, 6, 5, 2, 5, 1, 2], { 6: { kind: 'value', value: -1 } });
/** DummyStats vftable 0x1035e084. */
const IStats1100 = offlineIface('IStats1100', [
    1, 2, 3, 3, 2, 2, 4, 5, 1, 1, 0, 0, 1, 3, 1, 3, 1, 0, 1, 3, 1, 1, 3, 5, 3, 4, 7, 3, 5, 1, 1, 4, 2, 2,
], { 3: { kind: 'float' }, 12: EMPTY, 14: EMPTY, 18: EMPTY });
/** DummyUtils vftable 0x1035e900; slots 6 and 7 are new in 1.104. */
const IUtils1100 = offlineIface('IUtils1100', [1, 3, 3, 1, 6, 1, 0, 0]);
/** DummyStorage vftable 0x1035e1ac. Slot 8 hands out a file name. */
const IStorage1100 = offlineIface('IStorage1100', [1, 3, 3, 1, 1, 1, 1, 0, 1, 3, 1, 2, 2, 4, 2, 3, 5, 2, 0, 1, 1],
    { 8: EMPTY, 12: EMPTY, 15: GALAXY_ID, 19: INT64 });
/** DummyCustomNetworking vftable 0x1035dc64. */
const ICustomNetworking1100 = offlineIface('ICustomNetworking1100', [1, 1, 2, 4, 2, 4, 4, 3]);
/** The game server's FacadeListenerRegistrar. Nothing here answers a game server. */
const IServerListenerRegistrar = facadeIface('IServerListenerRegistrar', [[1, 'Destructor'], [2, 'Register'], [2, 'Unregister']]);

/** galaxy::api::IGalaxy of 1.100.2 — GalaxyTranslator vftable 0x103608bc, 19 slots. */
const IGalaxy1100 = facadeIface('IGalaxy1100', [
    [1, 'Destructor'], [1, 'Init'], [3, 'InitOverload3'], [4, 'InitOverload4'], [0, 'Shutdown'],
    [0, 'GetUser'], [0, 'GetFriends'], [0, 'GetMatchmaking'], [0, 'GetNetworking'], [0, 'GetServerNetworking'],
    [0, 'GetStats'], [0, 'GetUtils'], [0, 'GetApps'], [0, 'GetStorage'], [0, 'GetCustomNetworking'],
    [0, 'GetListenerRegistrar'], [0, 'GetServerListenerRegistrar'], [0, 'ProcessData'], [0, 'GetError'],
]);

const IGALAXY_1100_GETTERS: ReadonlyArray<readonly [string, string]> = [
    ['GetUser', 'IUser1100'],
    ['GetFriends', 'IFriends1100'],
    ['GetMatchmaking', 'IMatchmaking1100'],
    ['GetNetworking', 'INetworking1100'],
    ['GetServerNetworking', 'INetworking1100'],
    ['GetStats', 'IStats1100'],
    ['GetUtils', 'IUtils1100'],
    // AppsFacade vftable 0x1035e94c has the arities and the answers of 1.139.
    ['GetApps', 'IAppsFacade139'],
    ['GetStorage', 'IStorage1100'],
    ['GetCustomNetworking', 'ICustomNetworking1100'],
    ['GetListenerRegistrar', 'IListenerRegistrar'],
    ['GetServerListenerRegistrar', 'IServerListenerRegistrar'],
];

/** IGalaxy slot name -> the interface whose object that getter must hand back. */
const IGALAXY_GETTERS: ReadonlyArray<readonly [string, string]> = [
    ['GetUser', 'IUser'],
    ['GetFriends', 'IFriends'],
    ['GetMatchmaking', 'IMatchmaking'],
    ['GetNetworking', 'INetworking'],
    ['GetNetworking2', 'INetworking'],
    ['GetStats', 'IStats'],
    ['GetListenerRegistrar', 'IListenerRegistrar'],
    ['GetUnknown11', 'IGalaxyUnknown'],
];
const IGALAXY_DEC2015_GETTERS: ReadonlyArray<readonly [string, string]> = [
    ...IGALAXY_GETTERS,
    ['GetUser', 'IUserDec2015'],
    ['GetFriends', 'IFriendsDec2015'],
    ['GetMatchmaking', 'IMatchmakingDec2015'],
    ['GetStats', 'IStatsDec2015'],
];

/**
 * The free-function generation's interfaces, each the subobject at +0x34 of the facade
 * the matching getter hands out. Named after the RTTI class the transcription came from,
 * because that — not the SDK header we do not have — is what was measured.
 *
 * Slot NAMES are the shipped DLL's own: every facade method pushes its name as a literal
 * for its `%s: …: error=%s` log line, so the names are read out of the binary like the
 * arities. The three slots the DLL never names keep a positional one.
 *
 * galaxy::api::IUser — PeerUserFacade vftable 0x10896c84, 38 slots.
 * SignInPS4/XB1/Xbox log "method not available on this platform" and throw; slot 12 logs
 * "Specified method is not implemented on current facade" and throws. They have no normal
 * return, so there is nothing for them to answer.
 */
const USER_FACADE_SLOTS: readonly SlotSpec[] = [
    [1, 'Destructor'],
    [0, 'SignedIn'],
    [1, 'GetGalaxyID', sret(8)],
    [3, 'SignInCredentials'],
    [2, 'SignInToken'],
    [1, 'SignInLauncher'],
    [4, 'SignInSteam'],
    [2, 'SignInGalaxy'],
    [0, 'SignInPS4'],
    [0, 'SignInXB1'],
    [0, 'SignInXbox'],
    [5, 'SignInXBLive'],
    [1, 'Slot12'],
    [1, 'SignInAnonymousTelemetry'],
    [2, 'SignInServerKey'],
    [3, 'SignInAuthorizationCode'],
    [0, 'SignOut'],
    [3, 'RequestUserData'],
    [2, 'IsUserDataAvailable'],
    [3, 'GetUserData', str('')],
    [5, 'GetUserDataCopy'],
    [3, 'SetUserData'],
    [2, 'GetUserDataCount'],
    [7, 'GetUserDataByIndex'],
    [2, 'DeleteUserData'],
    [0, 'IsLoggedOn'],
    [3, 'RequestEncryptedAppTicket'],
    [3, 'GetEncryptedAppTicket'],
    [5, 'CreateOpenIDConnection'],
    [7, 'LoginWithOpenIDConnect'],
    [0, 'GetSessionID'],
    [0, 'GetAccessToken', str('')],
    [2, 'GetAccessTokenCopy'],
    [0, 'GetRefreshToken', str('')],
    [2, 'GetRefreshTokenCopy'],
    [0, 'GetIDToken', str('')],
    [2, 'GetIDTokenCopy'],
    [2, 'ReportInvalidAccessToken'],
];
const IUserFacade = facadeIface('IUserFacade', USER_FACADE_SLOTS);
/** The same of 1.152.1 — PeerUserFacade vftable 0x10887c4c, 36 slots. */
const IUserFacade1521 = facadeIface('IUserFacade1521', USER_FACADE_SLOTS.filter(([, name]) => !name.includes('OpenID')));
/** galaxy::api::IStats — StatsFacade vftable 0x10899a98, 35 slots. */
const IStatsFacade = facadeIface('IStatsFacade', [
    [1, 'Destructor'],
    [3, 'RequestUserStatsAndAchievements'],
    [3, 'GetStatInt'],
    [3, 'GetStatFloat'],
    [2, 'SetStatInt'],
    [2, 'SetStatFloat'],
    [4, 'UpdateAvgRateStat'],
    [5, 'GetAchievement'],
    [1, 'SetAchievement'],
    [1, 'ClearAchievement'],
    [1, 'StoreStatsAndAchievements'],
    [1, 'ResetStatsAndAchievements'],
    [1, 'GetAchievementDisplayName', str('')],
    [3, 'GetAchievementDisplayNameCopy'],
    [1, 'GetAchievementDescription', str('')],
    [3, 'GetAchievementDescriptionCopy'],
    [1, 'IsAchievementVisible'],
    [1, 'IsAchievementVisibleWhileLocked'],
    [1, 'RequestLeaderboards'],
    [1, 'GetLeaderboardDisplayName', str('')],
    [3, 'GetLeaderboardDisplayNameCopy'],
    [1, 'GetLeaderboardSortMethod'],
    [1, 'GetLeaderboardDisplayType'],
    [4, 'RequestLeaderboardEntriesGlobal'],
    [6, 'RequestLeaderboardEntriesAroundUser'],
    [4, 'RequestLeaderboardEntriesForUsers'],
    [4, 'GetRequestedLeaderboardEntry'],
    [7, 'GetRequestedLeaderboardEntryWithDetails'],
    [4, 'SetLeaderboardScore'],
    [6, 'SetLeaderboardScoreWithDetails'],
    [1, 'GetLeaderboardEntryCount'],
    [2, 'FindLeaderboard'],
    [5, 'FindOrCreateLeaderboard'],
    [3, 'RequestUserTimePlayed'],
    [2, 'GetUserTimePlayed'],
]);
/** galaxy::api::IUtils — PeerUtilsFacade vftable 0x1089aa14, 10 slots. */
const IUtilsFacade = facadeIface('IUtilsFacade', [
    [1, 'Destructor'],
    [3, 'GetImageSize'],
    [3, 'GetImageRGBA'],
    [1, 'RegisterForNotification'],
    [7, 'GetNotification'],
    [1, 'ShowOverlayWithWebPage'],
    [0, 'IsOverlayVisible'],
    [0, 'GetOverlayState'],
    [1, 'DisableOverlayPopups'],
    [0, 'GetGogServicesConnectionState'],
]);
/** galaxy::api::IApps — AppsFacade vftable 0x1089b514, 7 slots. */
const APPS_FACADE_SLOTS: readonly SlotSpec[] = [
    [1, 'Destructor'],
    [2, 'IsDlcInstalled'],
    [3, 'IsDlcOwned'],
    [2, 'GetCurrentGameLanguage', str('english')],
    [4, 'GetCurrentGameLanguageCopy'],
    [2, 'GetCurrentGameLanguageCode', str('en-US')],
    [4, 'GetCurrentGameLanguageCodeCopy'],
];
const IAppsFacade = facadeIface('IAppsFacade', APPS_FACADE_SLOTS);
/** The same of 1.152.1 — AppsFacade vftable 0x1088c4d0, 6 slots. */
const IAppsFacade1521 = facadeIface('IAppsFacade1521', APPS_FACADE_SLOTS.filter(([, name]) => name !== 'IsDlcOwned'));
/** galaxy::api::IFriends — FriendsFacade vftable 0x10897758, 41 slots. */
const IFriendsFacade = facadeIface('IFriendsFacade', friendsSlots(true));

/**
 * galaxy::api::IUser of SDK 1.139 — PeerUserFacade vftable 0x1077e344, 28 slots. No launcher,
 * Xbox Live, telemetry, authorization-code or OpenID sign-in, no refresh and ID tokens.
 */
const IUserFacade139 = facadeIface('IUserFacade139', [
    [1, 'Destructor'],
    [0, 'SignedIn'],
    [1, 'GetGalaxyID', sret(8)],
    [3, 'SignInCredentials'],
    [2, 'SignInToken'],
    [4, 'SignInSteam'],
    [2, 'SignInGalaxy'],
    [0, 'SignInUWP'],
    [0, 'SignInPS4'],
    [0, 'SignInXB1'],
    [1, 'Slot10'],
    [2, 'SignInServerKey'],
    [0, 'SignOut'],
    [3, 'RequestUserData'],
    [2, 'IsUserDataAvailable'],
    [3, 'GetUserData', str('')],
    [5, 'GetUserDataCopy'],
    [3, 'SetUserData'],
    [2, 'GetUserDataCount'],
    [7, 'GetUserDataByIndex'],
    [2, 'DeleteUserData'],
    [0, 'IsLoggedOn'],
    [3, 'RequestEncryptedAppTicket'],
    [3, 'GetEncryptedAppTicket'],
    [0, 'GetSessionID'],
    [0, 'GetAccessToken', str('')],
    [2, 'GetAccessTokenCopy'],
    [2, 'ReportInvalidAccessToken'],
]);
/** galaxy::api::IApps of SDK 1.139 — AppsFacade vftable 0x10783184, 4 slots. */
const IAppsFacade139 = facadeIface('IAppsFacade139', [
    [1, 'Destructor'],
    [2, 'IsDlcInstalled'],
    [2, 'GetCurrentGameLanguage', str('english')],
    [4, 'GetCurrentGameLanguageCopy'],
]);
/** galaxy::api::IFriends of SDK 1.139 — FriendsFacade vftable 0x1077eb34, 39 slots. */
const IFriendsFacade139 = facadeIface('IFriendsFacade139', friendsSlots(false));

/** Both measured releases agree on IFriends, except for the two rich presence key getters. */
function friendsSlots(richPresenceKeys: boolean): SlotSpec[] {
    return [
        [1, 'Destructor'],
        [0, 'GetDefaultAvatarCriteria'],
        [1, 'SetDefaultAvatarCriteria'],
        [4, 'RequestUserInformation'],
        [2, 'IsUserInformationAvailable'],
        [0, 'GetPersonaName', str('')],
        [2, 'GetPersonaNameCopy'],
        [0, 'GetPersonaState'],
        [2, 'GetFriendPersonaName', str('')],
        [4, 'GetFriendPersonaNameCopy'],
        [2, 'GetFriendPersonaState'],
        [3, 'GetFriendAvatarUrl', str('')],
        [5, 'GetFriendAvatarUrlCopy'],
        [3, 'GetFriendAvatarImageID'],
        [5, 'GetFriendAvatarImageRGBA'],
        [3, 'IsFriendAvatarImageRGBAAvailable'],
        [1, 'RequestFriendList'],
        [2, 'IsFriend'],
        [0, 'GetFriendCount'],
        [2, 'GetFriendByIndex', sret(8)],
        [3, 'SendFriendInvitation'],
        [1, 'RequestFriendInvitationList'],
        [1, 'RequestSentFriendInvitationList'],
        [0, 'GetFriendInvitationCount'],
        [3, 'GetFriendInvitationByIndex'],
        [4, 'RespondToFriendInvitation'],
        [3, 'DeleteFriend'],
        [3, 'SetRichPresence'],
        [2, 'DeleteRichPresence'],
        [1, 'ClearRichPresence'],
        [3, 'RequestRichPresence'],
        [3, 'GetRichPresence', str('')],
        [5, 'GetRichPresenceCopy'],
        [2, 'GetRichPresenceCount'],
        [7, 'GetRichPresenceByIndex'],
        ...(richPresenceKeys ? [
            [3, 'GetRichPresenceKeyByIndex', str('')],
            [5, 'GetRichPresenceKeyByIndexCopy'],
        ] satisfies SlotSpec[] : []),
        [1, 'ShowOverlayInviteDialog'],
        [4, 'SendInvitation'],
        [2, 'FindUser'],
        [2, 'IsUserInTheSameGame'],
    ];
}

/** What tells one shipped Galaxy.dll from another. */
export interface ShippedGogGalaxy {
    readonly version: PeFileVersion | null;
    /** TimeDateStamp of the PE header. */
    readonly linked: number;
}

interface MeasuredVersion {
    readonly major: number;
    readonly minor: number;
    readonly build: number;
}

/** Which interface each getter of the free-function facade hands out in one SDK release. */
export interface GogGalaxyRelease extends MeasuredVersion {
    readonly user: string;
    readonly apps: string;
    readonly friends: string;
    readonly stats: string;
    readonly utils: string;
}

/** Measured releases, oldest first. IStats and IUtils are the same in all of them. */
export const GOG_GALAXY_RELEASES: readonly GogGalaxyRelease[] = [
    { major: 1, minor: 139, build: 2, user: 'IUserFacade139', apps: 'IAppsFacade139', friends: 'IFriendsFacade139',
        stats: 'IStatsFacade', utils: 'IUtilsFacade' },
    { major: 1, minor: 152, build: 1, user: 'IUserFacade1521', apps: 'IAppsFacade1521', friends: 'IFriendsFacade',
        stats: 'IStatsFacade', utils: 'IUtilsFacade' },
    { major: 1, minor: 152, build: 6, user: 'IUserFacade', apps: 'IAppsFacade', friends: 'IFriendsFacade',
        stats: 'IStatsFacade', utils: 'IUtilsFacade' },
];
const NEWEST_RELEASE = GOG_GALAXY_RELEASES[GOG_GALAXY_RELEASES.length - 1]!;

/**
 * The measured release for a shipped Galaxy.dll: its own, else the newest one before it —
 * slots move only when a release changes the interface — else the oldest we have. A build
 * before the first measured one of its minor version takes that one.
 */
function newestUpTo<T extends MeasuredVersion>(releases: readonly T[], version: PeFileVersion): T {
    const rank = (v: { major: number; minor: number }) => v.major * 0x10000 + v.minor;
    let found = releases[0]!;
    for (const release of releases) {
        const newer = rank(release) - rank(version);
        if (newer < 0 || (newer === 0 && (release.build <= version.build || rank(found) !== rank(version)))) found = release;
    }
    return found;
}

export function gogGalaxyReleaseFor(version: PeFileVersion | null): GogGalaxyRelease {
    return version ? newestUpTo(GOG_GALAXY_RELEASES, version) : NEWEST_RELEASE;
}

/** The factory generation's IGalaxy, oldest release first. */
const FACTORY_RELEASES: readonly (MeasuredVersion & { readonly galaxy: string })[] = [
    { major: 0, minor: 0, build: 0, galaxy: 'IGalaxyDec2015' },
    { major: 1, minor: 100, build: 2, galaxy: 'IGalaxy1100' },
    { major: 1, minor: 104, build: 2, galaxy: 'IGalaxy1100' },
];
/** Those without a version, by the link date of the measured DLL. */
const UNNUMBERED_FACTORY_RELEASES: readonly { readonly linked: number; readonly galaxy: string }[] = [
    { linked: 1433323326, galaxy: 'IGalaxy' },
    { linked: 1449585834, galaxy: 'IGalaxyDec2015' },
];

/** The IGalaxy layout that GalaxyFactory hands out for a shipped Galaxy.dll. */
export function gogGalaxyFactoryFor({ version, linked }: ShippedGogGalaxy): string {
    if (version) return newestUpTo(FACTORY_RELEASES, version).galaxy;
    const [june, december] = UNNUMBERED_FACTORY_RELEASES;
    return (linked < december!.linked ? june! : december!).galaxy;
}

/** Which interface every getter hands out, in either generation. */
const layoutsFor = (shipped: ShippedGogGalaxy) => ({ ...gogGalaxyReleaseFor(shipped.version), galaxy: gogGalaxyFactoryFor(shipped) });
const NOTHING_SHIPPED: ShippedGogGalaxy = { version: null, linked: 0 };

const INTERFACES: readonly InterfaceDescriptor[] = [
    IGalaxy, IErrorManager, IError, IErrorFacade,
    IUser, IFriends, IMatchmaking, INetworking, IStats, IListenerRegistrar, IGalaxyUnknown,
    IGalaxyDec2015, IUserDec2015, IFriendsDec2015, IMatchmakingDec2015, IStatsDec2015,
    IUserFacade, IStatsFacade, IUtilsFacade, IAppsFacade, IFriendsFacade, IUserFacade1521, IAppsFacade1521,
    IUserFacade139, IAppsFacade139, IFriendsFacade139,
    IGalaxy1100, IUser1100, IFriends1100, IMatchmaking1100, INetworking1100, IStats1100, IUtils1100, IStorage1100,
    ICustomNetworking1100, IServerListenerRegistrar,
];

const gogGalaxyDescriptor: ModuleDescriptor = {
    name: 'galaxy',
    functions: [],
    interfaces: [...INTERFACES],
};

/**
 * The published shape — interface name -> pushed-arg count per slot, in slot order.
 * Derived from the descriptors the vtables are actually built from, so the test that
 * pins it is testing what the guest gets rather than a second copy of the numbers.
 */
export const GOG_GALAXY_INTERFACE_LAYOUTS: Readonly<Record<string, readonly number[]>> =
    Object.freeze(Object.fromEntries(
        INTERFACES.map((d) => [d.name, Object.freeze(d.methods.map((m) => m.params.length))])));

/**
 * `${interface}_${method}` -> the slot's return kind, for the slots where 0 is not an
 * answer the real method can give. The pinned counterpart of the layouts above: a slot
 * silently reclassified as void is a NULL the guest dereferences.
 */
export const GOG_GALAXY_SLOT_RETURNS: ReadonlyMap<string, SlotReturn> = slotReturns;

/** Every interface this module publishes, for the tests that pin their shape. */
export const GOG_GALAXY_INTERFACES: readonly InterfaceDescriptor[] = INTERFACES;

/** The only error we report: a pointer that the SDK could not have used. */
const INVALID_ARGUMENT = { type: 1, name: 'GalaxyInvalidArgumentError', message: 'Invalid argument' };

let vtables: Record<string, VTableInfo> | null = null;
let galaxyInstance = 0;
/** One object per interface name — the SDK's own getters are singletons too. */
const singletons = new Map<string, number>();
/** Status of the LAST SDK call — see IErrorManager::GetError below. */
let lastCallFailed = false;
/** The free-function generation's "the singletons exist" state — set by Init, cleared by Shutdown. */
let apiInitialized = false;
/** The facade layouts of the Galaxy.dll this bundle ships. */
let release = layoutsFor(NOTHING_SHIPPED);
/** IListenerRegistrar's table: listener type -> guest IGalaxyListener objects. */
const listeners = new Map<number, Set<number>>();
/** Answers the next ProcessData delivers, oldest first. */
const pendingAnswers: ListenerCall[] = [];
/** Backing store for the `const char*` slots, keyed by text. */
const stringPool = new Map<string, number>();
const ZERO_SRET = new Uint8Array(16);

const LISTENER_TYPE_AUTH = 7;
const AUTH_LISTENER_ON_FAILURE = 2;
const AUTH_FAILURE_GALAXY_SERVICE_NOT_AVAILABLE = 1;
const AUTH_FAILURE_GALAXY_NOT_INITIALIZED = 6;

/** One virtual call on every listener of a type, and on the one its request named. */
interface ListenerCall {
    type: number;
    requestListener: number;
    slot: number;
    args: number[];
}

/**
 * A C string in guest memory with a PROCESS-LIFETIME address. The SDK's `const char*`
 * getters promise a pointer that outlives the call — titles cache it — so this comes from
 * a system block that we never release, and an unreleased block is never handed to
 * another owner. Interning by text keeps repeat calls at one allocation.
 */
function guestString(process: Process, text: string): number {
    const existing = stringPool.get(text);
    if (existing) return existing;
    const bytes = new Uint8Array(text.length + 1);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
    const addr = process.memory.allocSystemBlock(bytes.length) >>> 0;
    Mem.writeBytes(addr, bytes);
    stringPool.set(text, addr);
    return addr;
}

export function resetGogGalaxyState(): void {
    vtables = null;
    galaxyInstance = 0;
    singletons.clear();
    lastCallFailed = false;
    apiInitialized = false;
    release = layoutsFor(NOTHING_SHIPPED);
    listeners.clear();
    pendingAnswers.length = 0;
    stringPool.clear();
}

/** Settle the facade layouts for the Galaxy.dll of a bundle. */
export function selectGogGalaxyRelease(dll: ShippedGogGalaxy, path: string): void {
    const { version, linked } = dll;
    release = layoutsFor(dll);
    const shipped = version ? `${version.major}.${version.minor}.${version.build}` : `without a version, linked ${linked}`;
    const measured = `${release.major}.${release.minor}.${release.build} (free functions) and ${release.galaxy} (GalaxyFactory)`;
    if (version ? [...GOG_GALAXY_RELEASES, ...FACTORY_RELEASES].some((r) => r.major === version.major && r.minor === version.minor && r.build === version.build)
        : UNNUMBERED_FACTORY_RELEASES.some((r) => r.linked === linked)) {
        Logger.log(LogCategory.SYSTEM, `[Galaxy] ${path}: GOG SDK ${shipped}`);
    } else {
        Logger.warn(LogCategory.SYSTEM,
            `[Galaxy] ${path}: GOG SDK ${shipped} is not a measured release — using the layouts of ${measured}. ` +
            `A slot that moved in between pops the wrong number of arguments.`);
    }
}

/** The layouts in force. */
export const selectedGogGalaxyLayouts = (): Readonly<ReturnType<typeof layoutsFor>> => release;

/** Run the listeners' methods as guest code, one after another, inside the suspended ProcessData. */
function deliverAnswers(process: Process, ctx: unknown, answers: readonly ListenerCall[]): ThunkResult | number {
    const queue = answers.flatMap((call) => {
        const targets = new Set(listeners.get(call.type));
        if (call.requestListener) targets.add(call.requestListener);
        return [...targets].map((listener) => ({ call, listener }));
    });
    const callbacks = process.dispatcher.callbackManager;
    let frameId = 0;
    const next = (): number => {
        for (let item = queue.shift(); item; item = queue.shift()) {
            const { call, listener } = item;
            // An earlier listener may have removed and freed this one.
            if (listener !== call.requestListener && !listeners.get(call.type)?.has(listener)) continue;
            const vtable = Mem.readUint32(listener) ?? 0;
            const method = vtable ? (Mem.readUint32(vtable + call.slot * 4) ?? 0) : 0;
            if (!method) {
                Logger.warn(LogCategory.SYSTEM, `[Galaxy] listener 0x${listener.toString(16)} of type ${call.type} has no method ${call.slot}`);
                continue;
            }
            const { callbackId } = callbacks.invokeCallback(method, call.args, 0, () => (next() ? null : 0), false,
                `Galaxy listener type ${call.type}`, frameId, { thisPtr: listener });
            if (callbackId) return callbackId;
        }
        return 0;
    };
    if (queue.length === 0) return 0;
    frameId = callbacks.saveSuspendedThunkContext(ctx, 0, 'Galaxy ProcessData');
    if (!frameId) return 0;
    const callbackId = next();
    if (!callbackId) {
        callbacks.abandonSuspendedFrame(frameId);
        return 0;
    }
    return { value: 0, suspendedForCallback: true, callbackId, stackCleanup: 0 };
}

export function createGogGalaxyExports(process: Process): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    const objectFor = (name: string): number => {
        const existing = singletons.get(name);
        if (existing) return existing;
        if (!vtables) vtables = createVTablesFromDescriptor(process, gogGalaxyDescriptor);
        const vtable = vtables[name]?.address ?? 0;
        const obj = vtable ? createComObject(vtable) : 0;
        if (obj) singletons.set(name, obj);
        return obj;
    };

    exports[GOG_GALAXY_EXPORTS.createInstance] = () =>
        (galaxyInstance = objectFor(release.galaxy));
    // GetInstance is a plain read of the SDK's static (Galaxy.dll 0x1002bd10: `mov eax,
    // [globals]; ret`), so it answers NULL before CreateInstance and after ResetInstance —
    // which is what the one call site that checks (`if (GetInstance()) ProcessData()`) is
    // testing for. The unchecked sites all run after a successful CreateInstance.
    exports[GOG_GALAXY_EXPORTS.getInstance] = () => galaxyInstance;
    exports[GOG_GALAXY_EXPORTS.getErrorManager] = () => objectFor('IErrorManager');
    // ResetInstance drops the SDK's singleton (it destroys it and NULLs the static). It is
    // itself an SDK call and it succeeds, which clears the error the failed call left
    // behind; without that the standing error outlives the reset and every later frame
    // reports a failure belonging to a call the title already handled.
    exports[GOG_GALAXY_EXPORTS.resetInstance] = () => {
        galaxyInstance = 0;
        lastCallFailed = false;
        return 0;
    };

    // Default for every interface method: a no-op that SUCCEEDS. A sub-interface method
    // answers 0 — these return void, bool, an id or a string, and there is nothing
    // truthful to invent for them; only the arity above is load-bearing.
    for (const descriptor of INTERFACES) {
        for (const m of descriptor.methods) {
            exports[`${descriptor.name}_${m.name}`] = () => { lastCallFailed = false; return 0; };
        }
    }

    // …except an IGalaxy getter, which must hand back the sub-interface object. The real
    // ones never answer NULL: they throw when the SDK is not initialised, so a caller
    // dereferences the result without checking.
    for (const [slot, target] of IGALAXY_GETTERS) {
        exports[`IGalaxy_${slot}`] = () => { lastCallFailed = false; return objectFor(target); };
    }
    for (const [slot, target] of IGALAXY_DEC2015_GETTERS) {
        exports[`IGalaxyDec2015_${slot}`] = () => { lastCallFailed = false; return objectFor(target); };
    }
    for (const [slot, target] of IGALAXY_1100_GETTERS) {
        exports[`IGalaxy1100_${slot}`] = () => { lastCallFailed = false; return objectFor(target); };
    }

    // Init SUCCEEDS. The SDK initialises locally — the Galaxy client is needed for the
    // online features, not to construct the interfaces — so reporting a failure here sends
    // a title down a teardown path it did not have to take: WWP answers a failed Init with
    // ResetInstance, and the very next subsystem then dereferences GetInstance() without
    // checking. `lastCallFailed` stays as the error model's one moving part, for an
    // operation we later find genuinely cannot work offline.
    exports['IGalaxy_Init'] = () => { lastCallFailed = false; return 0; };

    // `GetError` reports the LAST call, not a standing condition — the SDK clears it on
    // every successful call, and a title's per-frame pump asks right after a local no-op
    // that did succeed. Answering "error" unconditionally makes every such frame log a
    // failure that did not happen. IGalaxy slot 13 is the same query (Galaxy.dll 0x10012150
    // tail-calls GetErrorManager()->GetError()).
    const getError = () => (lastCallFailed ? objectFor('IError') : 0);
    exports['IErrorManager_GetError'] = getError;
    exports['IGalaxy_GetError'] = getError;
    exports['IGalaxyDec2015_GetError'] = getError;
    exports['IGalaxy1100_GetError'] = getError;
    exports[GOG_GALAXY_API_EXPORTS.getError] = () => (lastCallFailed ? objectFor('IErrorFacade') : 0);
    for (const { name } of [IError, IErrorFacade]) {
        exports[`${name}_GetName`] = () => guestString(process, INVALID_ARGUMENT.name);
        exports[`${name}_GetMsg`] = () => guestString(process, INVALID_ARGUMENT.message);
        exports[`${name}_GetType`] = () => INVALID_ARGUMENT.type;
    }

    // ── The free-function facade ────────────────────────────────────────────────────
    // `Init` takes `const InitOptions&`, so the one pushed argument is a guest pointer
    // the real SDK dereferences. Validate the whole extent it reads against the region
    // map before trusting it: a bounds test would accept a pointer into THUNK_CODE or a
    // red zone. We read nothing out of it — there is nothing in a client id or a config
    // path a locally-constructed SDK can act on — but a reference the real Init would
    // have faulted on must not read back as a clean success.
    exports[GOG_GALAXY_API_EXPORTS.init] = (_ctx, mem, args) => {
        const options = args[0] >>> 0;
        if (!isValidAddress(mem, options, GOG_GALAXY_INIT_OPTIONS_SIZE, 'r')) {
            Logger.warn(LogCategory.SYSTEM,
                `[Galaxy] api::Init: unreadable InitOptions& 0x${options.toString(16)}`);
            lastCallFailed = true;
            return 0;
        }
        apiInitialized = true;
        lastCallFailed = false;
        return 0;
    };

    // Shutdown destroys the singletons and NULLs the statics behind them, so the getters
    // answer NULL again afterwards. Our objects are kept — the guest may still hold a
    // pointer to one, and handing the same object back on a later Init costs nothing.
    exports[GOG_GALAXY_API_EXPORTS.shutdown] = () => {
        apiInitialized = false;
        pendingAnswers.length = 0;
        lastCallFailed = false;
        return 0;
    };

    exports['IListenerRegistrar_Register'] = (_ctx, _mem, args) => {
        const type = args[0] >>> 0, listener = args[1] >>> 0;
        let ofType = listeners.get(type);
        if (!ofType) listeners.set(type, ofType = new Set());
        if (listener) ofType.add(listener);
        lastCallFailed = false;
        return 0;
    };
    exports['IListenerRegistrar_Unregister'] = (_ctx, _mem, args) => {
        listeners.get(args[0] >>> 0)?.delete(args[1] >>> 0);
        lastCallFailed = false;
        return 0;
    };
    const authFailure = (requestListener: number, reason: number): ListenerCall =>
        ({ type: LISTENER_TYPE_AUTH, requestListener, slot: AUTH_LISTENER_ON_FAILURE, args: [reason] });
    for (const m of IUser1100.methods) {
        if (!m.name.startsWith('SignIn')) continue;
        exports[`IUser1100_${m.name}`] = () => {
            pendingAnswers.push(authFailure(0, AUTH_FAILURE_GALAXY_NOT_INITIALIZED));
            lastCallFailed = false;
            return 0;
        };
    }
    for (const { user } of GOG_GALAXY_RELEASES) {
        for (const m of GOG_GALAXY_INTERFACES.find((d) => d.name === user)!.methods) {
            if (!m.name.startsWith('SignIn')) continue;
            const last = m.params.length - 1;
            exports[`${user}_${m.name}`] = (_ctx, _mem, args) => {
                pendingAnswers.push(authFailure(last < 0 ? 0 : args[last] >>> 0, AUTH_FAILURE_GALAXY_SERVICE_NOT_AVAILABLE));
                lastCallFailed = false;
                return 0;
            };
        }
    }

    // The per-frame pump. It must stay cheap: titles call it once per frame, some once per
    // subsystem per frame.
    exports[GOG_GALAXY_API_EXPORTS.processData] = (ctx) =>
        (pendingAnswers.length === 0 ? 0 : deliverAnswers(process, ctx, pendingAnswers.splice(0)));
    exports['IGalaxy1100_ProcessData'] = exports[GOG_GALAXY_API_EXPORTS.processData]!;
    exports['IGalaxy1100_Shutdown'] = () => { pendingAnswers.length = 0; lastCallFailed = false; return 0; };

    // The getters are a read of the singleton with a NULL check, not a throwing accessor:
    // `mov eax,[g]; test eax,eax; je -> xor eax,eax`. So NULL before Init and after
    // Shutdown is the SHIPPED behaviour, not a decline of ours, and answering an object
    // there would be the invention.
    const apiGetter = (target: 'user' | 'apps' | 'friends' | 'stats' | 'utils') => () => {
        if (!apiInitialized) return 0;
        lastCallFailed = false;
        return objectFor(release[target]);
    };
    exports[GOG_GALAXY_API_EXPORTS.user] = apiGetter('user');
    exports[GOG_GALAXY_API_EXPORTS.apps] = apiGetter('apps');
    exports[GOG_GALAXY_API_EXPORTS.friends] = apiGetter('friends');
    exports[GOG_GALAXY_API_EXPORTS.stats] = apiGetter('stats');
    exports[GOG_GALAXY_API_EXPORTS.utils] = apiGetter('utils');
    // A function-local static in the SDK, so listeners can register before Init.
    exports[GOG_GALAXY_API_EXPORTS.listenerRegistrar] = () => objectFor('IListenerRegistrar');

    // …and the slots where 0 is not a value the real method can return. Installed AFTER
    // the blanket no-op loop above, which is what makes that loop's "answer 0" a decision
    // about void/bool/integer slots rather than a default applied to everything.
    for (const [key, ret] of slotReturns) {
        if (ret.kind === 'str') {
            exports[key] = () => { lastCallFailed = false; return guestString(process, ret.text); };
        } else if (ret.kind === 'value') {
            exports[key] = () => { lastCallFailed = false; return ret.value >>> 0; };
        } else if (ret.kind === 'int64') {
            exports[key] = () => { lastCallFailed = false; return returnInt64(process.v86, 0); };
        } else if (ret.kind === 'float') {
            exports[key] = () => { lastCallFailed = false; fpuPush(process.v86, 0); return 0; };
        } else {
            exports[key] = (_ctx, mem, args) => {
                const out = args[0] >>> 0;
                if (!isValidAddress(mem, out, ret.bytes, 'rw')) { lastCallFailed = true; return 0; }
                // Zero IS the answer: an all-zero GalaxyID is the invalid one, which is
                // what "nobody is signed in" means. Leaving the caller's uninitialised
                // buffer alone would hand it a plausible id instead.
                Mem.writeBytes(out, ZERO_SRET.subarray(0, ret.bytes));
                lastCallFailed = false;
                return out;
            };
        }
    }

    return exports;
}
