/**
 * The GOG Galaxy SDK's published vtable shapes, pinned.
 *
 * Slot ORDER and per-slot PUSHED-ARG COUNT are the whole contract: the guest calls slot N
 * and the stub's `RET imm16` pops what that slot declares, so an inserted, reordered or
 * mis-sized slot walks the caller's ESP off its own frame and faults somewhere with no
 * connection to Galaxy. The numbers below are transcriptions from the shipped binaries
 * (provenance in modules/galaxy/gog-sdk.ts) — this file exists so an edit has to change
 * them deliberately, and it asserts them literally rather than through a snapshot so a
 * missing baseline cannot make it vacuous.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
    createGogGalaxyExports,
    GOG_GALAXY_INIT_OPTIONS_SIZE,
    GOG_GALAXY_INTERFACE_LAYOUTS,
    GOG_GALAXY_INTERFACES,
    GOG_GALAXY_RELEASES,
    GOG_GALAXY_SLOT_RETURNS,
    gogGalaxyFactoryFor,
    gogGalaxyReleaseFor,
    resetGogGalaxyState,
    selectedGogGalaxyLayouts,
} from "../../src/worker/modules/galaxy/gog-sdk";
import { GOG_GALAXY_API_EXPORTS, GOG_GALAXY_EXPORTS } from "../../src/worker/modules/galaxy/gog-exports";
import { galaxyModule } from "../../src/worker/api/galaxy.api";
import { Galaxy } from "../../src/worker/modules/galaxy";
import { hleModuleMayHaveImage, replacePackage } from "../../src/worker/core/hle-system-catalog";
import { peWithVersion } from "./helpers/pe-with-version";
import { Mem } from "../../src/worker/core/memory/mem-accessor";

/** GalaxyFactory generation — Galaxy.dll of Worms World Party (see gog-sdk.ts). */
const FACTORY_LAYOUTS: Record<string, number[]> = {
    IGalaxy: [1, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    IErrorManager: [1, 0],
    IError: [1, 0, 0, 0, 2],
    IUser: [1, 0, 1, 0, 3, 2, 0, 1, 2, 0, 5, 1, 0],
    IFriends: [1, 0, 2, 3, 2, 2, 1, 0, 1],
    IMatchmaking: [1, 2, 0, 3, 3, 2, 2, 2, 2, 2, 2, 4, 2, 3, 4, 2, 7, 3, 5, 4, 4, 9, 3, 3, 4, 6],
    INetworking: [1, 6, 5, 2, 5, 1, 2],
    IStats: [1, 2, 3, 3, 2, 2, 4, 5, 1, 1, 0, 0, 1, 1, 1, 0, 1, 1, 1, 3, 5, 3, 4, 3],
    IListenerRegistrar: [1, 2, 2],
    IGalaxyUnknown: [1, 0, 0, 0, 0, 0, 0, 0],
};

/** The same generation half a year later — Galaxy.dll of Blackwell Legacy. */
const FACTORY_DEC2015_LAYOUTS: Record<string, number[]> = {
    IGalaxyDec2015: FACTORY_LAYOUTS.IGalaxy!,
    IUserDec2015: [1, 0, 1, 1, 0, 3, 2, 0, 1, 2, 0, 5, 1, 0, 2, 3, 0, 1, 3, 2],
    IFriendsDec2015: [1, 0, 2, 2, 3, 0, 0, 2, 2, 1, 0, 1, 2, 4, 5],
    IMatchmakingDec2015: [1, 2, 0, 3, 3, 2, 2, 2, 2, 2, 2, 4, 2, 3, 4, 2, 7, 3, 5, 4, 4, 9, 3, 3, 4, 6, 5, 7],
    IStatsDec2015: [1, 2, 3, 3, 2, 2, 4, 5, 1, 1, 0, 0, 1, 1, 1, 0, 1, 3, 1, 1, 3, 5, 3, 4, 7, 3, 5, 1, 1, 4, 3, 3],
};

/** galaxy::api free-function generation — Galaxy.dll of The Bard's Tale ARPG. */
const API_LAYOUTS: Record<string, number[]> = {
    IUserFacade: [
        1, 0, 1, 3, 2, 1, 4, 2, 0, 0, 0, 5, 1, 1, 2, 3, 0, 3, 2,
        3, 5, 3, 2, 7, 2, 0, 3, 3, 5, 7, 0, 0, 2, 0, 2, 0, 2, 2,
    ],
    IStatsFacade: [
        1, 3, 3, 3, 2, 2, 4, 5, 1, 1, 1, 1, 1, 3, 1, 3, 1, 1,
        1, 1, 3, 1, 1, 4, 6, 4, 4, 7, 4, 6, 1, 2, 5, 3, 2,
    ],
    IUtilsFacade: [1, 3, 3, 1, 7, 1, 0, 0, 1, 0],
    IAppsFacade: [1, 2, 3, 2, 4, 2, 4],
    IFriendsFacade: [
        1, 0, 1, 4, 2, 0, 2, 0, 2, 4, 2, 3, 5, 3, 5, 3, 1, 2, 0, 2, 3,
        1, 1, 0, 3, 4, 3, 3, 2, 1, 3, 3, 5, 2, 7, 3, 5, 1, 4, 2, 2,
    ],
    IErrorFacade: [1, 0, 0, 0, 3, 2],
};

/** The same generation, SDK 1.152.1 — Galaxy.dll of The Dark Eye: Chains of Satinav. */
const API_1521_LAYOUTS: Record<string, number[]> = {
    IUserFacade1521: [
        1, 0, 1, 3, 2, 1, 4, 2, 0, 0, 0, 5, 1, 1, 2, 3, 0, 3, 2,
        3, 5, 3, 2, 7, 2, 0, 3, 3, 0, 0, 2, 0, 2, 0, 2, 2,
    ],
    IAppsFacade1521: [1, 2, 2, 4, 2, 4],
};

/** The same generation, SDK 1.139.2 — Galaxy.dll of Batman: Arkham Asylum GOTY. */
const API_139_LAYOUTS: Record<string, number[]> = {
    IUserFacade139: [1, 0, 1, 3, 2, 4, 2, 0, 0, 0, 1, 2, 0, 3, 2, 3, 5, 3, 2, 7, 2, 0, 3, 3, 0, 0, 2, 2],
    IAppsFacade139: [1, 2, 2, 4],
    IFriendsFacade139: [
        1, 0, 1, 4, 2, 0, 2, 0, 2, 4, 2, 3, 5, 3, 5, 3, 1, 2, 0, 2, 3,
        1, 1, 0, 3, 4, 3, 3, 2, 1, 3, 3, 5, 2, 7, 1, 4, 2, 2,
    ],
};
/** GalaxyFactory generation, SDK 1.100.2 — Galaxy.dll of DOOM 3 BFG Edition; the end of IUtils is of 1.104.2, Deponia. */
const FACTORY_1100_LAYOUTS: Record<string, number[]> = {
    IGalaxy1100: [1, 1, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    IUser1100: [1, 0, 1, 1, 1, 4, 1, 3, 2, 2, 3, 5, 2, 2, 7, 1, 0, 2, 3, 0, 0, 2, 1],
    IFriends1100: [1, 3, 0, 2, 0, 2, 4, 2, 3, 5, 3, 5, 3, 0, 2, 0, 2, 2, 1, 0, 2, 3, 5, 2, 7, 1, 3],
    IMatchmaking1100: [1, 4, 1, 3, 3, 2, 2, 2, 2, 3, 2, 2, 4, 3, 2, 3, 2, 2, 3, 5, 4, 2, 7, 3, 5, 7, 4, 4, 9, 3, 3, 4, 6],
    INetworking1100: [1, 6, 5, 2, 5, 1, 2],
    IStats1100: [1, 2, 3, 3, 2, 2, 4, 5, 1, 1, 0, 0, 1, 3, 1, 3, 1, 0, 1, 3, 1, 1, 3, 5, 3, 4, 7, 3, 5, 1, 1, 4, 2, 2],
    IUtils1100: [1, 3, 3, 1, 6, 1, 0, 0],
    IStorage1100: [1, 3, 3, 1, 1, 1, 1, 0, 1, 3, 1, 2, 2, 4, 2, 3, 5, 2, 0, 1, 1],
    ICustomNetworking1100: [1, 1, 2, 4, 2, 4, 4, 3],
    IServerListenerRegistrar: [1, 2, 2],
};
const ALL_LAYOUTS = {
    ...FACTORY_LAYOUTS, ...FACTORY_DEC2015_LAYOUTS, ...FACTORY_1100_LAYOUTS, ...API_LAYOUTS, ...API_139_LAYOUTS, ...API_1521_LAYOUTS,
};

describe("GOG Galaxy vtable layouts", () => {
    for (const [name, args] of Object.entries(ALL_LAYOUTS)) {
        test(`${name} publishes ${args.length} slots with the measured arities`, () => {
            const published = GOG_GALAXY_INTERFACE_LAYOUTS[name];
            expect(published).toBeDefined();
            expect(published!.length).toBe(args.length);
            expect([...published!]).toEqual(args);
        });
    }

    test("every published interface is pinned here", () => {
        expect(Object.keys(GOG_GALAXY_INTERFACE_LAYOUTS).sort())
            .toEqual(Object.keys(ALL_LAYOUTS).sort());
    });

    test("slot 0 is MSVC's scalar deleting destructor everywhere — one pushed flag", () => {
        for (const args of Object.values(GOG_GALAXY_INTERFACE_LAYOUTS)) {
            expect(args[0]).toBe(1);
        }
    });

    // The two generations describe the same interface NAMES at different shapes; sharing
    // one of those layouts across both is the mistake this asserts against.
    test("the api generation's IUser is not the factory generation's", () => {
        expect(GOG_GALAXY_INTERFACE_LAYOUTS.IUserFacade)
            .not.toEqual(GOG_GALAXY_INTERFACE_LAYOUTS.IUser as number[]);
    });
});

describe("GOG Galaxy SDK releases", () => {
    const at = (major: number, minor: number, build = 0) => gogGalaxyReleaseFor({ major, minor, build, revision: 0 });
    const slot = (iface: string, index: number) => {
        const method = GOG_GALAXY_INTERFACES.find((d) => d.name === iface)!.methods[index]!;
        return [method.name, method.params.length];
    };

    test("each measured DLL gets its own layouts", () => {
        expect(at(1, 139, 2)).toMatchObject({ user: "IUserFacade139", apps: "IAppsFacade139" });
        expect(at(1, 152, 1)).toMatchObject({ user: "IUserFacade1521", apps: "IAppsFacade1521", friends: "IFriendsFacade" });
        expect(at(1, 152, 6)).toMatchObject({ user: "IUserFacade", apps: "IAppsFacade" });
    });

    test("an unmeasured release takes the newest measured one before it", () => {
        expect(at(1, 145).user).toBe("IUserFacade139");
        expect(at(1, 139).user).toBe("IUserFacade139");
        expect(at(1, 152).user).toBe("IUserFacade1521");
        expect(at(1, 152, 4).user).toBe("IUserFacade1521");
        expect(at(1, 152, 9).user).toBe("IUserFacade");
        expect(at(1, 160).user).toBe("IUserFacade");
        expect(at(2, 0).user).toBe("IUserFacade");
        expect(at(1, 100).user).toBe("IUserFacade139");
        expect(gogGalaxyReleaseFor(null).user).toBe("IUserFacade");
    });

    test("GalaxyFactory hands out the IGalaxy of its release", () => {
        const factory = (major: number, minor: number) => gogGalaxyFactoryFor({ version: { major, minor, build: 0, revision: 0 }, linked: 0 });
        expect(factory(1, 100)).toBe("IGalaxy1100");
        expect(factory(1, 104)).toBe("IGalaxy1100");
        expect(factory(1, 120)).toBe("IGalaxy1100");
        expect(factory(1, 88)).toBe("IGalaxyDec2015");
    });

    test("a DLL without a version is told by its link date", () => {
        const factory = (linked: number) => gogGalaxyFactoryFor({ version: null, linked });
        expect([0, 1433323326, 1449585833].map(factory)).toEqual(["IGalaxy", "IGalaxy", "IGalaxy"]);
        expect([1449585834, 1500000000].map(factory)).toEqual(["IGalaxyDec2015", "IGalaxyDec2015"]);
    });

    // The two calls of a real 1.100 client that end the program over the older table: a stub
    // that pops four arguments of three, and a slot past its end.
    test("the slots a 1.100 client calls are the methods it means", () => {
        expect(slot("IGalaxy1100", 2)).toEqual(["InitOverload3", 3]);
        expect(slot("IGalaxy", 2)).toEqual(["InitOverload", 4]);
        expect(slot("IGalaxy1100", 15)).toEqual(["GetListenerRegistrar", 0]);
        expect(slot("IGalaxy1100", 17)).toEqual(["ProcessData", 0]);
        expect(slot("IUser1100", 6)).toEqual(["SignIn6", 1]);
        expect(slot("IStats1100", 25)[1]).toBe(4);
    });

    test("every release names published interfaces", () => {
        for (const { user, apps, friends, stats, utils } of GOG_GALAXY_RELEASES) {
            for (const name of [user, apps, friends, stats, utils]) expect(GOG_GALAXY_INTERFACE_LAYOUTS[name]).toBeDefined();
        }
    });

    // The two calls of a real 1.139 client whose slot belongs to another method in 1.152.
    test("the slots a 1.139 client calls are the methods it means", () => {
        const old = at(1, 139, 2), current = at(1, 152, 6);
        expect(slot(old.user, 6)).toEqual(["SignInGalaxy", 2]);
        expect(slot(current.user, 6)).toEqual(["SignInSteam", 4]);
        expect(slot(old.apps, 2)).toEqual(["GetCurrentGameLanguage", 2]);
        expect(slot(current.apps, 2)).toEqual(["IsDlcOwned", 3]);
    });
});

/**
 * The slots whose real method returns a POINTER. Answering 0 for one of these is the bug
 * this pins: the SDK's `const char*` getters return an empty string, never NULL, so the
 * guest `strcmp`s the result unchecked — which is how a live boot died inside
 * `IApps::GetCurrentGameLanguage`. A slot dropping off this list is that bug returning.
 */
const POINTER_SLOTS: Record<string, { kind: string; text?: string; bytes?: number; value?: number }> = {
    // What the offline classes of 1.100.2 return where it is not a zero in EAX.
    ...Object.fromEntries(["IUser1100_Slot10", "IUser1100_Slot20", "IFriends1100_Slot2", "IFriends1100_Slot5", "IFriends1100_Slot8",
        "IFriends1100_Slot21", "IMatchmaking1100_Slot18", "IMatchmaking1100_Slot24", "IStats1100_Slot12", "IStats1100_Slot14",
        "IStats1100_Slot18", "IStorage1100_Slot8", "IStorage1100_Slot12"].map((slot) => [slot, { kind: "str", text: "" }])),
    ...Object.fromEntries(["IUser1100_Slot2", "IFriends1100_Slot16", "IMatchmaking1100_Slot6", "IMatchmaking1100_Slot12",
        "IMatchmaking1100_Slot30", "IStorage1100_Slot15"].map((slot) => [slot, { kind: "sret", bytes: 8 }])),
    // What the translators of 2015 return when their call fails.
    ...Object.fromEntries(["IUserDec2015_Slot8", "IUserDec2015_Slot16", "IFriends_Slot1", "IFriends_Slot2", "IFriends_Slot3",
        "IFriendsDec2015_Slot1", "IFriendsDec2015_Slot3", "IFriendsDec2015_Slot4",
        ...["IMatchmaking", "IMatchmakingDec2015"].flatMap((iface) => [`${iface}_Slot13`, `${iface}_Slot18`]),
        ...["IStats", "IStatsDec2015"].flatMap((iface) => [`${iface}_Slot12`, `${iface}_Slot13`, `${iface}_Slot16`]),
    ].map((slot) => [slot, { kind: "str", text: "" }])),
    ...Object.fromEntries(["IUser_Slot2", "IUserDec2015_Slot2", "IFriendsDec2015_Slot7",
        ...["IMatchmaking", "IMatchmakingDec2015"].flatMap((iface) => [6, 11, 23].map((slot) => `${iface}_Slot${slot}`)),
    ].map((slot) => [slot, { kind: "sret", bytes: 8 }])),
    IStats_Slot3: { kind: "float" },
    IStatsDec2015_Slot3: { kind: "float" },
    INetworking_Slot6: { kind: "value", value: -1 },
    IUser1100_Slot19: { kind: "int64" },
    IStorage1100_Slot19: { kind: "int64" },
    IStats1100_Slot3: { kind: "float" },
    INetworking1100_Slot6: { kind: "value", value: -1 },
    // Struct by value: the one pushed argument is MSVC's hidden return buffer, and the
    // callee hands that pointer back in EAX.
    IUserFacade_GetGalaxyID: { kind: "sret", bytes: 8 },
    IUserFacade_GetUserData: { kind: "str", text: "" },
    IUserFacade_GetAccessToken: { kind: "str", text: "" },
    IUserFacade_GetRefreshToken: { kind: "str", text: "" },
    IUserFacade_GetIDToken: { kind: "str", text: "" },
    IStatsFacade_GetAchievementDisplayName: { kind: "str", text: "" },
    IStatsFacade_GetAchievementDescription: { kind: "str", text: "" },
    IStatsFacade_GetLeaderboardDisplayName: { kind: "str", text: "" },
    // The DLL's OWN defaults, read off the literals its body carries (0x1089b590 /
    // 0x1089b5d8). That is the oracle here, and it has to be: the title's dispatch
    // (exe 0x735180) is a chain of case-sensitive inline strcmps mapping french->2,
    // german->3, italian->9, korean->4, polish->5, russian->6, spanish->1 with EVERYTHING
    // ELSE falling through to English, so a typo, an empty string or "English" would all
    // still reach an English menu. Only comparing against the shipped literal can tell
    // the right answer from one that merely survives. Casing is load-bearing for the
    // same reason it is invisible: the compare folds no case, and the exe's uppercase
    // ENGLISH/FRENCH table belongs to something else — `?Apps@` has exactly one call
    // site in the image, and this is it.
    IAppsFacade_GetCurrentGameLanguage: { kind: "str", text: "english" },
    IAppsFacade_GetCurrentGameLanguageCode: { kind: "str", text: "en-US" },
    IUserFacade1521_GetGalaxyID: { kind: "sret", bytes: 8 },
    IUserFacade1521_GetUserData: { kind: "str", text: "" },
    IUserFacade1521_GetAccessToken: { kind: "str", text: "" },
    IUserFacade1521_GetRefreshToken: { kind: "str", text: "" },
    IUserFacade1521_GetIDToken: { kind: "str", text: "" },
    IAppsFacade1521_GetCurrentGameLanguage: { kind: "str", text: "english" },
    IAppsFacade1521_GetCurrentGameLanguageCode: { kind: "str", text: "en-US" },
    IUserFacade139_GetGalaxyID: { kind: "sret", bytes: 8 },
    IUserFacade139_GetUserData: { kind: "str", text: "" },
    IUserFacade139_GetAccessToken: { kind: "str", text: "" },
    IAppsFacade139_GetCurrentGameLanguage: { kind: "str", text: "english" },
    ...Object.fromEntries(["IFriendsFacade", "IFriendsFacade139"].flatMap((iface) => [
        [`${iface}_GetPersonaName`, { kind: "str", text: "" }],
        [`${iface}_GetFriendPersonaName`, { kind: "str", text: "" }],
        [`${iface}_GetFriendAvatarUrl`, { kind: "str", text: "" }],
        [`${iface}_GetFriendByIndex`, { kind: "sret", bytes: 8 }],
        [`${iface}_GetRichPresence`, { kind: "str", text: "" }],
    ])),
    IFriendsFacade_GetRichPresenceKeyByIndex: { kind: "str", text: "" },
};

describe("GOG Galaxy slot return kinds", () => {
    test("exactly the measured slots with an answer other than 0 are declared", () => {
        expect([...GOG_GALAXY_SLOT_RETURNS.keys()].sort())
            .toEqual(Object.keys(POINTER_SLOTS).sort());
    });

    for (const [key, expected] of Object.entries(POINTER_SLOTS)) {
        test(`${key} answers a ${expected.kind}`, () => {
            expect(GOG_GALAXY_SLOT_RETURNS.get(key)).toEqual(expected as never);
        });
    }

    // Slots are reached by `${interface}_${method}`, and the stub table is keyed by that
    // name — so two slots sharing one name collapse to a single stub, and the slot with
    // the other arity gets that stub's RET N. The layout test cannot see it: the method
    // count, and so the published arity list, stays right.
    test("no interface names two slots the same", () => {
        for (const descriptor of GOG_GALAXY_INTERFACES) {
            const names = descriptor.methods.map((m) => m.name);
            expect([descriptor.name, names.length])
                .toEqual([descriptor.name, new Set(names).size]);
        }
    });

    // A pointer slot is reached by NAME, so a rename that loses the declaration would
    // otherwise pass the layout test and silently restore the NULL.
    test("every declared slot name exists on its interface", () => {
        for (const key of GOG_GALAXY_SLOT_RETURNS.keys()) {
            const iface = key.slice(0, key.indexOf("_"));
            expect(GOG_GALAXY_INTERFACE_LAYOUTS[iface]).toBeDefined();
        }
    });
});

describe("GOG Galaxy exports", () => {
    const declared = new Map(galaxyModule.functions.map((f) => [f.name, f]));

    test("the 10 free-function names the api generation asks for are declared", () => {
        expect(Object.values(GOG_GALAXY_API_EXPORTS).sort()).toEqual([
            "?Apps@api@galaxy@@YAPAVIApps@12@XZ",
            "?Friends@api@galaxy@@YAPAVIFriends@12@XZ",
            "?GetError@api@galaxy@@YAPBVIError@12@XZ",
            "?Init@api@galaxy@@YAXABUInitOptions@12@@Z",
            "?ListenerRegistrar@api@galaxy@@YAPAVIListenerRegistrar@12@XZ",
            "?ProcessData@api@galaxy@@YAXXZ",
            "?Shutdown@api@galaxy@@YAXXZ",
            "?Stats@api@galaxy@@YAPAVIStats@12@XZ",
            "?User@api@galaxy@@YAPAVIUser@12@XZ",
            "?Utils@api@galaxy@@YAPAVIUtils@12@XZ",
        ]);
        for (const name of Object.values(GOG_GALAXY_API_EXPORTS)) {
            expect(declared.has(name)).toBe(true);
        }
    });

    // `YA` is __cdecl: the caller cleans up, so the stub must `ret` and pop nothing.
    // Declaring these stdcall-with-cleanup-0 would read the same for the void ones and
    // pop 4 from under Init's caller.
    test("the free functions are cdecl, and only Init takes an argument", () => {
        for (const name of Object.values(GOG_GALAXY_API_EXPORTS)) {
            const fn = declared.get(name)!;
            expect(fn.callingConvention).toBe("cdecl");
            expect(fn.params.length).toBe(name === GOG_GALAXY_API_EXPORTS.init ? 1 : 0);
        }
    });

    test("the factory entry points are untouched", () => {
        for (const name of Object.values(GOG_GALAXY_EXPORTS)) {
            expect(declared.has(name)).toBe(true);
        }
    });

    test("InitOptions is validated over the extent the real Init reads", () => {
        // Fields at +0x00 .. +0x1c (word) — see the provenance note in gog-sdk.ts.
        expect(GOG_GALAXY_INIT_OPTIONS_SIZE).toBe(0x20);
    });

    // The Unreal audio Galaxy.dll shares this module name; assignStubsOnce reports a
    // collision rather than overwriting, and a duplicate declaration here would lay two
    // stub bodies under one name.
    test("no export name is declared twice", () => {
        const names = galaxyModule.functions.map((f) => f.name);
        expect(names.length).toBe(new Set(names).size);
    });
});

describe("the Galaxy.dll that a bundle ships", () => {
    afterEach(() => { resetGogGalaxyState(); replacePackage("galaxy", false); });

    /** The layouts that the module takes after it has looked at this DLL. */
    async function layoutsOf(minor: number, exports: readonly string[], build = 2, module = new Galaxy()) {
        const image = peWithVersion(0x10000 | minor, build << 16, exports);
        Object.assign(module, { ctx: { process: { loader: { readShippedDll: async () => ({ image, path: "C:\\GAME\\Galaxy.dll" }) } } } });
        await module.prepareForBundle();
        const { galaxy, user } = selectedGogGalaxyLayouts();
        return { galaxy, user };
    }

    test("decides the layouts in both generations, by its exports and its version", async () => {
        expect(await layoutsOf(100, Object.values(GOG_GALAXY_EXPORTS))).toMatchObject({ galaxy: "IGalaxy1100" });
        expect(await layoutsOf(139, Object.values(GOG_GALAXY_API_EXPORTS))).toMatchObject({ user: "IUserFacade139" });
        expect(await layoutsOf(152, Object.values(GOG_GALAXY_API_EXPORTS), 1)).toMatchObject({ user: "IUserFacade1521" });
        expect(await layoutsOf(152, Object.values(GOG_GALAXY_API_EXPORTS), 6)).toMatchObject({ user: "IUserFacade" });
    });

    // Deponia and Satinav load it with LoadLibrary, which answers with an image if the module has one.
    test("has an image of ours when it is GOG's, and is loaded from the bundle when it is Unreal's", async () => {
        const module = new Galaxy();
        expect(hleModuleMayHaveImage("galaxy")).toBe(false);
        await layoutsOf(104, Object.values(GOG_GALAXY_EXPORTS), 2, module);
        expect(hleModuleMayHaveImage("galaxy")).toBe(true);
        await layoutsOf(104, ["_glxInit@4"], 2, module);
        expect(hleModuleMayHaveImage("galaxy")).toBe(false);
        await layoutsOf(104, Object.values(GOG_GALAXY_EXPORTS), 2, module);
        module.reset();
        expect(hleModuleMayHaveImage("galaxy")).toBe(false);
    });

    test("is not asked when it is the audio library of the same name", async () => {
        const { galaxy, user } = selectedGogGalaxyLayouts();
        expect(await layoutsOf(100, ["_glxInit@4"])).toEqual({ galaxy, user });
    });
});

describe("GOG Galaxy listeners", () => {
    const AUTH = 7, ON_AUTH_FAILURE = 0x5000, NOT_AVAILABLE = 1;
    const originalRead = Mem.readUint32;
    afterEach(() => { Mem.readUint32 = originalRead; resetGogGalaxyState(); });

    /** The exports over a callback manager that records each guest call; `finish` returns from it. */
    function sdk() {
        const calls: { fn: number; args: number[]; thisPtr?: number }[] = [];
        let complete: ((eax: number) => number | null) | undefined;
        const callbackManager = {
            saveSuspendedThunkContext: () => 1,
            abandonSuspendedFrame() {},
            invokeCallback(fn: number, args: number[], _cleanup: number, done: typeof complete, _cdecl: boolean,
                _source: string, _frame: number, options?: { thisPtr?: number }) {
                calls.push({ fn, args, thisPtr: options?.thisPtr }); complete = done;
                return { callbackId: calls.length };
            },
        };
        // Every listener points at one vtable whose slot 2 is OnAuthFailure.
        Mem.readUint32 = ((address: number) => (address === 0x4008 ? ON_AUTH_FAILURE : address >= 0x100 && address < 0x200 ? 0x4000 : 0)) as typeof Mem.readUint32;
        const exports = createGogGalaxyExports({ dispatcher: { callbackManager } } as unknown as Parameters<typeof createGogGalaxyExports>[0]);
        // As the dispatcher passes them: the pushed arguments, `this` stays in ECX.
        const call = (name: string, ...args: number[]) => (exports[name] as Function)({}, new Uint8Array(0), args);
        return { calls, call, finish: () => complete!(0), pump: () => call(GOG_GALAXY_API_EXPORTS.processData) };
    }

    test("a sign-in fails in the next ProcessData, for the registered and the named listener", () => {
        const { calls, call, finish, pump } = sdk();
        call("IListenerRegistrar_Register", AUTH, 0x100);
        call("IListenerRegistrar_Register", 12, 0x110);
        call("IUserFacade139_SignInGalaxy", 0, 0x120);
        expect(calls).toEqual([]);
        expect(pump()).toMatchObject({ suspendedForCallback: true, stackCleanup: 0 });
        expect(finish()).toBeNull();
        expect(finish()).toBe(0);
        expect(calls).toEqual([0x100, 0x120].map((thisPtr) => ({ fn: ON_AUTH_FAILURE, args: [NOT_AVAILABLE], thisPtr })));
        expect(pump()).toBe(0);
    });

    test("a listener removed before its turn is not called", () => {
        const { calls, call, finish, pump } = sdk();
        call("IListenerRegistrar_Register", AUTH, 0x100);
        call("IListenerRegistrar_Register", AUTH, 0x110);
        call("IUserFacade_SignInGalaxy", 0, 0);
        pump();
        call("IListenerRegistrar_Unregister", AUTH, 0x110);
        expect(finish()).toBe(0);
        expect(calls.map((c) => c.thisPtr)).toEqual([0x100]);
    });

    test("the ProcessData of a 1.100 IGalaxy delivers its sign-in failure", () => {
        const { calls, call, finish } = sdk();
        call("IListenerRegistrar_Register", AUTH, 0x100);
        call("IServerListenerRegistrar_Register", AUTH, 0x110);
        call("IUser1100_SignIn6", 0);
        expect(call("IGalaxy1100_ProcessData")).toMatchObject({ suspendedForCallback: true, stackCleanup: 0 });
        expect(finish()).toBe(0);
        expect(calls).toEqual([{ fn: ON_AUTH_FAILURE, args: [6], thisPtr: 0x100 }]);
        call("IUser1100_SignIn6", 0);
        call("IGalaxy1100_Shutdown");
        expect(call("IGalaxy1100_ProcessData")).toBe(0);
        expect(call("INetworking1100_Slot6", 0, 0)).toBe(0xffffffff);
    });

    test("nothing is delivered without a listener, or after Shutdown", () => {
        const { calls, call, pump } = sdk();
        call("IUserFacade_SignInGalaxy", 0, 0);
        expect(pump()).toBe(0);
        call("IUserFacade_SignInGalaxy", 0, 0x100);
        call(GOG_GALAXY_API_EXPORTS.shutdown);
        expect(pump()).toBe(0);
        expect(calls).toEqual([]);
    });
});
