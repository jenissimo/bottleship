/** What PlaySound and sndPlaySound play for each way to name a sound, and when they return. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { RegistryStore } from "../../src/worker/runtime/filesystem/registry";
import { WinMM } from "../../src/worker/modules/winmm";
import {
    CTRL_BITS_PER_SAMPLE, CTRL_BLOCK_BYTES, CTRL_DATA_LENGTH, CTRL_STATE, STATE_STOPPED, getCtrl, setCtrl,
} from "../../src/audio/audio-ring-buffer";
import { buildPcmWavImage } from "@bottleship/formats/audio";

const SYNC = 0, ASYNC = 1, NODEFAULT = 2, MEMORY = 4, NOSTOP = 0x10, PURGE = 0x40;
const ALIAS = 0x10000, FILENAME = 0x20000, RESOURCE = 0x40004, ALIAS_ID = 0x110000;
/** Below 64 KB a sound is named by a number. */
const NAME = 0x18000, IMAGE = 0x4000, MODULE = 0x10000;

type Posted = { type: string; payload: { id: number; sab: SharedArrayBuffer; origin: { api: string; name?: string }; reason?: string } };
const system = System.getInstance() as unknown as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const scope = globalThis as { postMessage?: unknown };
let savedPost: unknown;
let mem: Uint8Array;
let posted: Posted[];
let files: Map<string, Uint8Array>;
let slow: boolean;

const wave = (first: number, samples = 100) => buildPcmWavImage(new Uint8Array(samples * 2).fill(first), 1, 22050);

beforeEach(() => {
    for (const key of ["fileSystem", "registry", "process", "executablePath"]) saved[key] = system[key];
    savedPost = scope.postMessage;
    posted = [];
    scope.postMessage = (message: Posted) => posted.push(message);
    mem = new Uint8Array(0x20000);
    Mem.bind(() => mem);
    files = new Map();
    slow = false;
    const at = (path: string) => files.get(path.toLowerCase());
    system.executablePath = "C:\\Game\\game.exe";
    system.process = null;
    system.registry = new RegistryStore();
    system.fileSystem = {
        currentDir: "C:\\Game\\Data",
        resolvePath: (path: string) => /^[a-z]:/i.test(path) ? path : `C:\\Game\\Data\\${path}`,
        getFileSize: (path: string) => at(path)?.length ?? 0,
        openSync: (path: string) => slow ? null : { path, position: 0 },
        open: async (path: string) => ({ path, position: 0 }),
        readSync: (handle: { path: string; position: number }, length: number) =>
            at(handle.path)!.slice(handle.position, handle.position += Math.min(length, 64)),
        read: async (handle: { path: string }, length: number) => at(handle.path)!.slice(0, length),
    };
});
afterEach(() => {
    Object.assign(system, saved);
    scope.postMessage = savedPost;
});

function module() {
    const winmm = new WinMM();
    winmm.initialize({} as never);
    posted.length = 0;
    return winmm;
}
const call = (winmm: WinMM, name: string, ...args: number[]) =>
    (winmm.exports[name] as (ctx: unknown, m: Uint8Array, a: number[]) => number | Promise<number>)({ esp: 0 }, mem, args);
function ansi(text: string) { mem.set(new TextEncoder().encode(text + "\0"), NAME); return NAME; }
function wide(text: string) {
    const view = new DataView(mem.buffer);
    for (let i = 0; i <= text.length; i++) view.setUint16(NAME + i * 2, text.charCodeAt(i) || 0, true);
    return NAME;
}
const registered = () => posted.filter(m => m.type === "audio_register").map(m => m.payload);
const failures = () => posted.filter(m => m.type === "audio_failure").map(m => m.payload.reason);
const firstByte = (sab: SharedArrayBuffer) => new Uint8Array(sab, CTRL_BLOCK_BYTES, 1)[0];
/** The sounds heard so far, by the first byte of their samples. */
const played = () => registered().map(({ sab }) => firstByte(sab));

/** A module with one resource of the string type "WAVE" and the id 7. */
function putResource(image: Uint8Array) {
    const view = new DataView(mem.buffer), root = MODULE + 0x200;
    view.setUint16(MODULE, 0x5a4d, true);
    view.setUint32(MODULE + 0x3c, 0x80, true);
    view.setUint32(MODULE + 0x80, 0x4550, true);
    view.setUint16(MODULE + 0x98, 0x10b, true);
    view.setUint32(MODULE + 0x98 + 112, 0x200, true);
    const level = (at: number, named: boolean, key: number, target: number) => {
        view.setUint16(root + at + (named ? 12 : 14), 1, true);
        view.setUint32(root + at + 16, key, true);
        view.setUint32(root + at + 20, target, true);
    };
    level(0x00, true, 0x80000080, 0x80000020);
    level(0x20, false, 7, 0x80000040);
    level(0x40, false, 0x409, 0x60);
    view.setUint32(root + 0x60, 0x400, true);
    view.setUint32(root + 0x64, image.length, true);
    view.setUint16(root + 0x80, 4, true);
    for (let i = 0; i < 4; i++) view.setUint16(root + 0x82 + i * 2, "WAVE".charCodeAt(i), true);
    mem.set(image, MODULE + 0x400);
}

describe("the sound a name stands for", () => {
    test("a file is searched like a program: its extension may be missing, the program's folder comes first", () => {
        files.set("c:\\game\\data\\ding.wav", wave(1));
        files.set("c:\\game\\chord.wav", wave(2));
        files.set("c:\\game\\data\\chord.wav", wave(3));
        files.set("c:\\game\\data\\sfx\\hit.wav", wave(4));
        const winmm = module();
        expect(call(winmm, "PlaySoundA", ansi("ding.wav"), 0, FILENAME | ASYNC)).toBe(1);
        expect(call(winmm, "sndPlaySoundA", ansi("CHORD"), ASYNC)).toBe(1);
        expect(call(winmm, "PlaySoundW", wide("sfx/hit"), 0, ASYNC)).toBe(1);
        expect(call(winmm, "sndPlaySoundW", wide("C:\\Game\\Data\\ding.wav"), ASYNC)).toBe(1);
        expect(played()).toEqual([1, 2, 4, 1]);
        expect(registered()[0]!.origin).toEqual({ api: "PlaySound", name: "ding.wav" });
        expect(failures()).toEqual([]);
    });

    test("an event comes from the user's sound scheme, before a file with that name", () => {
        const registry = system.registry as RegistryStore;
        const seed = (scheme: string, event: string, data: string) => registry.seed({
            root: "HKCU", path: `AppEvents\\Schemes\\Apps\\${scheme}\\${event}\\.Current`, values: [{ name: "", type: "REG_SZ", data }],
        });
        seed(".Default", "SystemExclamation", "%SystemRoot%\\media\\alarm.wav");
        seed(".Default", "Jump", "C:\\WINDOWS\\media\\jump.wav");
        seed("game", "Jump", "C:\\Game\\jump.wav");
        system.process = { environment: new Map([["SystemRoot", "C:\\WINDOWS"]]) };
        files.set("c:\\windows\\media\\alarm.wav", wave(5));
        files.set("c:\\windows\\media\\jump.wav", wave(6));
        files.set("c:\\game\\jump.wav", wave(7));
        const winmm = module();
        const exclamation = "S".charCodeAt(0) | "!".charCodeAt(0) << 8;
        call(winmm, "PlaySoundA", ansi("SystemExclamation"), 0, ASYNC);
        call(winmm, "PlaySoundA", exclamation, 0, ALIAS_ID | ASYNC);
        call(winmm, "PlaySoundW", exclamation, 0, ALIAS_ID | ASYNC);
        call(winmm, "PlaySoundA", ansi("Jump"), 0, ASYNC);
        call(winmm, "PlaySoundA", ansi("Jump"), 0, ASYNC | 0x80);
        call(winmm, "PlaySoundA", ansi("Jump"), 0, ASYNC | FILENAME);
        expect(played()).toEqual([5, 5, 5, 6, 7, 7]);
        expect(call(winmm, "PlaySoundA", ansi("C:\\Game\\jump.wav"), 0, ASYNC | ALIAS | NODEFAULT)).toBe(0);
    });

    test("a resource has the type WAVE, although its flag contains the one for memory", () => {
        putResource(wave(8));
        const winmm = module();
        expect(call(winmm, "PlaySoundA", 7, MODULE, RESOURCE | ASYNC)).toBe(1);
        expect(call(winmm, "PlaySoundW", wide("#7"), MODULE, RESOURCE | ASYNC)).toBe(1);
        expect(played()).toEqual([8, 8]);
        expect(call(winmm, "PlaySoundA", 9, MODULE, RESOURCE | ASYNC | NODEFAULT)).toBe(0);
        expect(failures()).toEqual(["resource not found"]);
    });

    test("ADPCM is decoded", () => {
        // One mono IMA block: predictor 0x1234, step index 0, four bytes of silence.
        const image = new Uint8Array(20 + 20 + 8 + 8), view = new DataView(image.buffer);
        image.set(new TextEncoder().encode("RIFF"), 0);
        view.setUint32(4, image.length - 8, true);
        image.set(new TextEncoder().encode("WAVEfmt "), 8);
        [[16, 20, 4], [20, 0x11, 2], [22, 1, 2], [24, 22050, 4], [28, 11025, 4], [32, 8, 2], [34, 4, 2], [36, 2, 2], [38, 9, 2]]
            .forEach(([at, value, size]) => size === 4 ? view.setUint32(at!, value!, true) : view.setUint16(at!, value!, true));
        image.set(new TextEncoder().encode("data"), 40);
        view.setUint32(44, 8, true);
        view.setInt16(48, 0x1234, true);
        mem.set(image, IMAGE);
        expect(call(module(), "sndPlaySoundA", IMAGE, MEMORY | ASYNC)).toBe(1);
        const [{ sab }] = registered() as [Posted["payload"]];
        expect(getCtrl(sab, CTRL_BITS_PER_SAMPLE)).toBe(16);
        expect(getCtrl(sab, CTRL_DATA_LENGTH)).toBe(18);
        expect(new Int16Array(sab, CTRL_BLOCK_BYTES, 1)[0]).toBe(0x1234);
    });

    test("without the sound Windows plays the default one, unless the caller forbids it", () => {
        const winmm = module();
        expect(call(winmm, "PlaySoundA", ansi("gone.wav"), 0, FILENAME | ASYNC)).toBe(1);
        expect(played()).toEqual([]);
        (system.registry as RegistryStore).seed({
            root: "HKCU", path: "AppEvents\\Schemes\\Apps\\.Default\\SystemDefault\\.Current",
            values: [{ name: "", type: "REG_SZ", data: "C:\\WINDOWS\\media\\ding.wav" }],
        });
        files.set("c:\\windows\\media\\ding.wav", wave(9));
        expect(call(winmm, "PlaySoundA", ansi("gone.wav"), 0, FILENAME | ASYNC | NODEFAULT)).toBe(0);
        expect(played()).toEqual([]);
        expect(call(winmm, "PlaySoundA", ansi("gone.wav"), 0, FILENAME | ASYNC)).toBe(1);
        expect(played()).toEqual([9]);
        expect(failures()).toEqual(Array(3).fill("no such file or event"));
    });
});

describe("when the call returns", () => {
    test("without SND_ASYNC at the end of the sound", async () => {
        files.set("c:\\game\\speech.wav", wave(1, 22050 * 60));
        const pending = Promise.resolve(call(module(), "PlaySoundA", ansi("speech"), 0, SYNC));
        expect(await Promise.race([pending, Bun.sleep(30)])).toBeUndefined();
        setCtrl(registered()[0]!.sab, CTRL_STATE, STATE_STOPPED);
        expect(await pending).toBe(1);
    });

    test("without SND_ASYNC when another call stops the sound", async () => {
        files.set("c:\\game\\speech.wav", wave(1, 22050 * 60));
        const winmm = module();
        const pending = call(winmm, "PlaySoundA", ansi("speech"), 0, SYNC);
        expect(call(winmm, "PlaySoundA", 0, 0, 0)).toBe(1);
        expect(await pending).toBe(1);
    });

    test("without SND_ASYNC even when no audio device plays", async () => {
        files.set("c:\\game\\click.wav", wave(1));
        expect(await call(module(), "PlaySoundA", ansi("click"), 0, SYNC)).toBe(1);
    });
    test("with SND_ASYNC after a file that is not in memory yet has been read", async () => {
        slow = true;
        files.set("c:\\game\\music.wav", wave(3));
        const pending = call(module(), "PlaySoundA", ansi("music"), 0, ASYNC);
        expect(played()).toEqual([]);
        expect(await pending).toBe(1);
        expect(played()).toEqual([3]);
    });

    test("SND_NOSTOP gives way only to a sound that still plays", () => {
        mem.set(wave(1), IMAGE);
        const winmm = module();
        call(winmm, "PlaySoundA", IMAGE, 0, MEMORY | ASYNC);
        expect(call(winmm, "PlaySoundA", IMAGE, 0, MEMORY | ASYNC | NOSTOP)).toBe(0);
        setCtrl(registered()[0]!.sab, CTRL_STATE, STATE_STOPPED);
        expect(call(winmm, "PlaySoundA", IMAGE, 0, MEMORY | ASYNC | NOSTOP)).toBe(1);
        expect(played()).toEqual([1, 1]);
    });

    test("SND_PURGE stops and plays nothing", () => {
        mem.set(wave(1), IMAGE);
        const winmm = module();
        call(winmm, "PlaySoundA", IMAGE, 0, MEMORY | ASYNC);
        expect(call(winmm, "PlaySoundA", IMAGE, 0, MEMORY | ASYNC | PURGE)).toBe(1);
        expect(played()).toEqual([1]);
        expect(posted.at(-1)!.type).toBe("audio_unregister");
    });
});
