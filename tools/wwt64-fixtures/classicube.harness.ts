import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { createWorld } from "./classicube-world";
import { closeHarnessConnection, harness } from "../harness";
import { progress, untilProgress } from "../tests/helpers/progress-wait";
import type { Win64Process } from "../../src/worker/wwt/win64/process";

type Status = ReturnType<Win64Process["status"]>;
const { PNG } = require("pngjs") as {
    PNG: { sync: { read(data: Buffer): { width: number; height: number; data: Buffer } } };
};
const root = process.env.BS_WIN64_FIXTURES || "G:/playable/astra64";
const output = "logs/" + (process.env.BS_TAB || "wwt64") + "/classicube";
const diagnostics = process.argv.includes("--diagnostic");
const attach = process.argv.includes("--resume");
const record: Record<string, unknown> = {};
async function checked(chain: ReturnType<typeof harness>) {
    const result = await chain.run();
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.named;
}

async function state(): Promise<Status> {
    const s = (await checked(harness().call("win64"))).win64 as Status;
    assert.equal(s?.architecture, "amd64");
    assert.equal(s.fault, null);
    assert(!s.ended, "Process ended, code " + s.exitCode);
    if (!diagnostics) {
        assert.deepEqual(s.unresolved, []);
        assert.deepEqual(s.desktop.messageBoxes, []);
        assert.equal(s.com.invalidCalls, 0, s.com.lastError);
    }
    return s;
}

async function wait(label: string, done: (s: Status) => boolean) {
    let s = await state();
    await untilProgress(async () => {
        if (done(s)) return true;
        s = await state();
        return done(s);
    }, label, progress("Win64 slices, host calls and presents", () => [s.slices, s.cpu.hostCalls, s.gpu.presents]),
    { idleMs: 8000, capMs: label === "stability" ? 90000 : 30000, pollMs: label === "stability" ? 350 : 80 });
    record[label] = s;
    console.log(label, JSON.stringify({ slices: s.slices, presents: s.gpu.presents, draws: s.gpu.submittedDraws,
        error: s.com.lastError, audio: s.audio, unresolved: s.unresolved, dialogs: s.desktop.messageBoxes }));
    return s;
}

async function capture(name: string, source: "screen" | "layer" = "layer") {
    const shot = (await checked(harness().shot({ source }))).shot as { source: string; base64: string };
    assert.equal(shot.source, source);
    const bytes = Buffer.from(shot.base64, "base64");
    await Bun.write(output + "/" + name + ".png", bytes);
    return PNG.sync.read(bytes);
}

function showsGrass(frame: { width: number; height: number; data: Buffer }) {
    assert.deepEqual([frame.width, frame.height], [640, 480]);
    // Sample inside the middle plank, away from the crosshair and the seam.
    let green = 0;
    for (let y = 238; y <= 262; ++y) for (let x = 336; x <= 360; ++x) {
        const i = (y * frame.width + x) * 4;
        if (frame.data[i + 1] > frame.data[i] && frame.data[i + 1] > frame.data[i + 2]) ++green;
    }
    return green > 25 * 25 / 2;
}

async function frames(label: string, count: number) {
    const target = (await state()).gpu.presents + count;
    return wait(label, s => s.gpu.presents >= target);
}

function blocks(cw: Buffer) {
    const nbt = gunzipSync(cw);
    const key = Buffer.from("\x07\x00\x0aBlockArray");
    const i = nbt.indexOf(key);
    assert(i > 0);
    const len = nbt.readUInt32BE(i + key.length), offset = i + key.length + 4;
    assert.equal(len, 32 ** 3);
    assert(nbt.length >= offset + len);
    return nbt.subarray(offset, offset + len);
}

async function saveAndReopen() {
    const name = "verify" + Date.now().toString().slice(-9);
    const path = "maps\\" + name + ".cw";
    await checked(harness().move(480, 290).clickAt(480, 290));
    await frames("save-menu", 4);
    await capture("save-menu");
    const edit = harness().key(35);
    for (let i = 0; i < 24; i++) edit.key(8);
    for (const c of name) edit.key(c.toUpperCase().charCodeAt(0));
    await checked(edit);
    await frames("filename", 5);
    await capture("filename");
    await checked(harness().move(320, 260).clickAt(320, 260));
    await frames("saved", 12);
    await capture("saved");
    const read = async () => {
        const file = (await checked(harness().call("fsRead", path))).fsRead as { content: string; truncated: boolean };
        assert(!file.truncated);
        return Buffer.from(file.content, "base64");
    };
    const data = await read();
    const before = blocks(createWorld()), after = blocks(data);
    const changes = [];
    for (let i = 0; i < before.length; i++) if (after[i] !== before[i]) {
        changes.push({ x: i % 32, y: i >> 10, z: (i >> 5) % 32, from: before[i], to: after[i] });
    }
    record.save = { path, changes, sha256: createHash("sha256").update(data).digest("hex") };
    console.log("save", JSON.stringify(record.save).slice(0, 400));
    assert(changes.some(b => b.x === 16 && b.y === 8 && b.z === 17 && b.from === 5 && b.to === 0),
        "Expected a removed plank at the crosshair");
    await checked(harness().call("fsFlush"));
    await checked(harness().openWgb(root + "/cc14.wgb", { args: path }));
    await wait("reopened", s => s.gpu.presents >= 20 && s.com.indexedDraws > 100);
    assert.deepEqual(await read(), data, "Saved world changed after worker reload");
    const reopened = await capture("reopened");
    assert(showsGrass(reopened), "Expected grass through the gap");
}

async function interact(label: string, button: number) {
    const aim = await state();
    await checked(harness().clickHere(85, button));
    const result = await wait(label, s => s.gpu.presents >= aim.gpu.presents + 14 &&
        s.desktop.mouseDowns > aim.desktop.mouseDowns && s.desktop.mouseUps > aim.desktop.mouseUps &&
        s.audio.completed > aim.audio.completed);
    await capture(label);
    return result;
}

async function screenshot() {
    const list = async () => (await checked(harness().call("fsList", "screenshots"))).fsList as { name: string }[];
    const files = new Set((await list()).map(f => f.name));
    const last = await state();
    await checked(harness().key(123));
    await wait("readback", s => s.com.readbacks > last.com.readbacks);
    await frames("encoded", 5);
    const file = (await list()).find(f => /\.png$/i.test(f.name) && !files.has(f.name));
    assert(file, "No guest screenshot");
    const source = (await checked(harness().call("fsRead", "screenshots/" + file.name, { maxBytes: 4 << 20 })))
        .fsRead as { content: string; truncated: boolean };
    assert(!source.truncated);
    const bytes = Buffer.from(source.content, "base64");
    const png = PNG.sync.read(bytes);
    assert.deepEqual([png.width, png.height], [640, 480]);
    assert(new Set(new Uint32Array(png.data.buffer, png.data.byteOffset, 640 * 480)).size > 64);
    await Bun.write(output + "/guest.png", bytes);
}

async function exercise() {
    const first = await state();
    await checked(harness().moveRelative(95, -15));
    await wait("look", s => s.desktop.rawInput.dx !== first.desktop.rawInput.dx &&
        s.gpu.presents >= first.gpu.presents + 8);
    await capture("look");
    const begin = await frames("settled", 40);
    const end = await wait("stability", s => s.gpu.presents >= begin.gpu.presents + 900 &&
        s.gpu.draws === s.gpu.submittedDraws);
    assert.equal(end.com.draws, end.gpu.submittedDraws);
    assert.equal(end.com.presents, end.gpu.presents);
    assert.equal(end.com.maps, end.com.unmaps);
    assert.equal(end.com.liveObjects, begin.com.liveObjects);
    assert.equal(end.handles, begin.handles);
    assert(end.heap.committed <= begin.heap.committed + (1 << 20));
    assert.equal(end.audio.bytesPlayed, end.audio.bytesWritten);
    await capture("stable");
    await screenshot();
    await checked(harness().key(27));
    await frames("quit-menu", 5);
    await checked(harness().move(560, 455).clickAt(560, 455));
    let exit: Status = end;
    await untilProgress(async () => {
        exit = (await checked(harness().call("win64"))).win64 as Status;
        assert.equal(exit.fault, null);
        return exit.ended;
    }, "guest exit", progress("Win64 exit", () => exit.slices), { pollMs: 100, capMs: 12000 });
    assert.equal(exit.exitCode, 0);
    assert.equal(exit.handles, 0);
    record.exit = exit;
    console.log("exit", exit.exitCode, exit.gpu.presents, exit.gpu.submittedDraws);
}

try {
    if (attach) await checked(harness().resume());
    else await checked(harness().clearModals().soundLedger("start").openWgb(root + "/cc14.wgb"));
    const initial = await wait("world", s => s.gpu.presents >= 15 && s.com.indexedDraws > 100);
    const frame = await capture("world");
    await capture("screen", "screen");
    assert.equal(initial.gpu.api, 110);
    assert.equal(initial.com.presents, initial.gpu.presents);
    assert(initial.gpu.submittedDraws > 0);
    assert(!showsGrass(frame), "Expected a plank over the grass before digging");
    const colors = new Set(new Uint32Array(frame.data.buffer, frame.data.byteOffset, frame.width * frame.height));
    assert(colors.size > 64, "No textured scene");
    if (process.argv.includes("--input")) {
        if (process.argv.includes("--place")) {
            // Spawn points at the seam of two blocks. Aim inside the middle plank's face.
            const before = await state();
            await checked(harness().moveRelative(16, 0));
            await wait("aim", s => s.desktop.rawInput.dx !== before.desktop.rawInput.dx &&
                s.gpu.presents >= before.gpu.presents + 6);
            await interact("place", 1);
            await interact("remove", 0);
        }
        const dig = await interact("dig", 0);
        const start = await state();
        await checked(harness().key(87, { down: true }));
        const moved = await wait("move", s => s.desktop.keyDowns > dig.desktop.keyDowns && s.gpu.presents >= start.gpu.presents + 10);
        await checked(harness().key(87, { up: true }));
        await wait("release", s => s.desktop.keyUps > moved.desktop.keyUps && s.gpu.presents >= moved.gpu.presents + 5);
        await capture("move");
        const sound = await checked(harness().soundLedger("read").call("audioSignal"));
        record.sound = sound;
        const ledger = sound.soundLedger as { apis: { api: string; heard: number }[]; failures: unknown[] };
        assert(ledger.apis.some(api => api.api === "waveOut" && api.heard >= 2));
        assert.deepEqual(ledger.failures, []);
        await checked(harness().key(27));
        const menu = await state();
        await wait("menu", s => s.gpu.presents > menu.gpu.presents + 5);
        await capture("menu");
        if (process.argv.includes("--save")) await saveAndReopen();
    }
    if (process.argv.includes("--stability")) await exercise();
} catch (error) {
    record.report = await harness().report().run().catch(String);
    console.error(String(error));
    const failure = await harness().call("win64").run().catch(() => null);
    const s = failure?.named?.win64 as Status | undefined;
    if (s) console.error(JSON.stringify({ fault: s.fault, error: s.com.lastError, debug: s.debug,
        last: s.lastThunks.slice(-6), threads: s.threads, missing: s.unresolved, dialogs: s.desktop.messageBoxes }));
    if (s?.gpu.presents) await capture("failure").catch(String);
    process.exitCode = 1;
} finally {
    await harness().pause().run().catch(String);
    await Bun.write(output + "/run.json", JSON.stringify(record, null, 2));
    await closeHarnessConnection();
}
