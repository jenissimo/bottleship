/**
 * Random sequences of file calls, cut off at every change on the disk: each save has its old or its
 * new state afterwards. FUZZ_COUNT=20000 FUZZ_SEED=<n> for the long run.
 */
import { afterAll, expect, test } from "bun:test";
import type { ZipArchive } from "@bottleship/formats/zip";
import { LogCategory, Logger, LogLevel } from "../../src/worker/core/logger";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { FakeDirHandle, installFakeOpfs } from "./fixtures/fake-opfs";
import { recordCrashPoints, restoreCrashPoint, type CrashPoint } from "./fixtures/opfs-crash";
import { BUFFER_BYTES, fileCalls } from "./helpers/file-calls";

const saved = { navigator: globalThis.navigator };
const program = fileCalls(), { call, attach } = program;

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const CREATE_NEW = 1;
const CREATE_ALWAYS = 2;
const OPEN_EXISTING = 3;
const OPEN_ALWAYS = 4;
const TRUNCATE_EXISTING = 5;
const MOVEFILE_REPLACE_EXISTING = 1;
const FILE_BEGIN = 0;
const FILE_END = 2;

function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

async function mount(): Promise<VirtualFileSystem> {
    const next = new VirtualFileSystem();
    next.mountRom(null as unknown as ZipArchive, "rom", new Map());
    await next.initOverlay("test:save-fuzz");
    await next.ensureOverlayIndex();
    return next;
}

type FileSnapshot = Map<string, { path: string; bytes: Uint8Array }>;

async function snapshotVfs(vfs: VirtualFileSystem): Promise<FileSnapshot> {
    const out: FileSnapshot = new Map();
    const walk = async (dir: string) => {
        for (const entry of await vfs.listDirectory(dir)) {
            const full = dir.endsWith("\\") ? `${dir}${entry.name}` : `${dir}\\${entry.name}`;
            if (entry.kind === "dir") {
                await walk(full);
            } else {
                const size = vfs.getFileSize(full);
                const h = await vfs.open(full, GENERIC_READ, OPEN_EXISTING);
                const bytes = h ? await vfs.read(h, size) : new Uint8Array(0);
                out.set(full.toLowerCase(), { path: full, bytes });
            }
        }
    };
    await walk("C:\\");
    return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

function makePattern(tag: number, size: number): Uint8Array {
    const buf = new Uint8Array(size);
    buf.fill(tag & 0xff);
    if (size >= 4) {
        buf[0] = tag & 0xff;
        buf[1] = (tag >>> 8) & 0xff;
        buf[2] = size & 0xff;
        buf[3] = (size >>> 8) & 0xff;
    }
    return buf;
}

type Op =
    | { kind: "write_new"; name: string; tag: number; size: number; chunks: number; openAlways?: boolean }
    | { kind: "truncate"; name: string; newSize: number }
    | { kind: "append"; name: string; tag: number; extra: number }
    | { kind: "overwrite_piece"; name: string; tag: number; offset: number; size: number }
    | { kind: "move"; from: string; to: string; replace: boolean }
    | { kind: "delete"; name: string }
    | { kind: "mkdir"; name: string }
    | { kind: "rmdir"; name: string }
    | { kind: "multi_handle"; a: string; b: string; tagA: number; tagB: number; sizeA: number; sizeB: number }
    | { kind: "quicksave" };

const NAMES = [
    "Quick.sav",
    "OldQuick.sav",
    "Quick.tmp",
    "Save.ini",
    "slot1.dat",
    "QUICK.SAV",
    "Quick.Sav",
    "Sub\\a.dat",
    "Sub\\b.dat",
];
const DIRS = ["Sub", "Sub2", "SUB"];

function genOps(rng: () => number, tagBase: { v: number }): Op[] {
    const skipKnown = process.env.FUZZ_SKIP_KNOWN === "1";
    const pick = <T>(arr: T[]): T => arr[Math.floor(rng() * arr.length)]!;
    const count = 2 + Math.floor(rng() * 5);
    const ops: Op[] = [];
    let hasPiecewise = false;
    for (let i = 0; i < count; i++) {
        const r = rng();
        if (r < 0.25) {
            const openAlways = rng() < 0.2;
            if (openAlways) hasPiecewise = true;
            ops.push({
                kind: "write_new",
                name: pick(NAMES),
                tag: ++tagBase.v,
                size: 16 + Math.floor(rng() * 1200),
                chunks: 1 + Math.floor(rng() * 4),
                openAlways,
            });
        } else if (r < 0.35) {
            hasPiecewise = true;
            ops.push({ kind: "truncate", name: pick(NAMES), newSize: Math.floor(rng() * 400) });
        } else if (r < 0.45) {
            hasPiecewise = true;
            ops.push({ kind: "append", name: pick(NAMES), tag: ++tagBase.v, extra: 8 + Math.floor(rng() * 300) });
        } else if (r < 0.55) {
            hasPiecewise = true;
            ops.push({
                kind: "overwrite_piece",
                name: pick(NAMES),
                tag: ++tagBase.v,
                offset: Math.floor(rng() * 200),
                size: 8 + Math.floor(rng() * 200),
            });
        } else if (r < 0.72) {
            if (skipKnown && hasPiecewise) continue;
            const from = pick(NAMES);
            let to = pick(NAMES);
            if (to === from) to = from.toUpperCase() === from ? from.toLowerCase() : from.toUpperCase();
            const sameKey = from.toLowerCase() === to.toLowerCase();
            ops.push({ kind: "move", from, to, replace: skipKnown && sameKey ? false : rng() < 0.5 });
        } else if (r < 0.82) {
            if (skipKnown && hasPiecewise) continue;
            ops.push({ kind: "delete", name: pick(NAMES) });
        } else if (r < 0.88) {
            ops.push({ kind: rng() < 0.6 ? "mkdir" : "rmdir", name: pick(DIRS) });
        } else if (r < 0.94) {
            const a = pick(NAMES);
            let b = pick(NAMES);
            if (a.toLowerCase() === b.toLowerCase()) b = "Other.sav";
            ops.push({
                kind: "multi_handle",
                a,
                b,
                tagA: ++tagBase.v,
                tagB: ++tagBase.v,
                sizeA: 32 + Math.floor(rng() * 500),
                sizeB: 32 + Math.floor(rng() * 500),
            });
        } else {
            ops.push({ kind: "quicksave" });
        }
    }
    return ops;
}

async function writeChunked(handle: number, bytes: Uint8Array, chunks: number): Promise<void> {
    const step = Math.max(1, Math.ceil(bytes.length / chunks));
    for (let at = 0; at < bytes.length; at += step) {
        const part = bytes.subarray(at, Math.min(bytes.length, at + step));
        await program.write(handle, part);
    }
}

interface BurstRecord {
    before: FileSnapshot;
    after: FileSnapshot;
    piecewiseKeys: Set<string>;
    perFileValid: Map<string, Uint8Array[]>;
    points: CrashPoint[];
}

async function runSequence(ops: Op[]): Promise<{ ok: boolean; error?: string }> {
    let root = installFakeOpfs();
    let vfs = await mount();
    attach(vfs);

    // Seed initial committed save state
    for (const [name, tag, size] of [
        ["Quick.sav", 1, 400],
        ["OldQuick.sav", 2, 400],
        ["Save.ini", 3, 64],
    ] as const) {
        const h = await call("CreateFileA", program.from(`C:\\${name}`), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0x80, 0);
        await writeChunked(h, makePattern(tag, size), 1);
        await call("CloseHandle", h);
    }
    await vfs.flushAll();
    vfs = await mount();
    attach(vfs);

    // Split ops into bursts separated by `quicksave`
    const bursts: Op[][] = [[]];
    for (const op of ops) {
        if (op.kind === "quicksave") bursts.push([]);
        else bursts[bursts.length - 1]!.push(op);
    }

    for (const burst of bursts) {
        if (burst.length === 0) continue;
        const before = await snapshotVfs(vfs);
        const piecewiseKeys = new Set<string>();
        const perFileValid = new Map<string, Uint8Array[]>();
        for (const [k, v] of before) perFileValid.set(k, [v.bytes]);

        const recorder = recordCrashPoints(root);
        try {
            for (const op of burst) {
                if (op.kind === "write_new") {
                    const disp = op.openAlways ? OPEN_ALWAYS : CREATE_ALWAYS;
                    const h = await call("CreateFileA", program.from(`C:\\${op.name}`), GENERIC_WRITE, 0, 0, disp, 0x80, 0);
                    if (h !== 0xffffffff) {
                        const data = makePattern(op.tag, op.size);
                        await writeChunked(h, data, op.chunks);
                        await call("CloseHandle", h);
                        const key = `c:\\${op.name.toLowerCase()}`;
                        if (op.openAlways && before.has(key)) {
                            piecewiseKeys.add(key);
                            const cur = (await snapshotVfs(vfs)).get(key)?.bytes;
                            if (cur) {
                                const list = perFileValid.get(key) ?? [];
                                list.push(cur);
                                perFileValid.set(key, list);
                            }
                        } else {
                            const list = perFileValid.get(key) ?? [];
                            list.push(data);
                            perFileValid.set(key, list);
                        }
                    }
                } else if (op.kind === "truncate") {
                    const h = await call("CreateFileA", program.from(`C:\\${op.name}`), GENERIC_WRITE, 0, 0, OPEN_EXISTING, 0x80, 0);
                    if (h !== 0xffffffff) {
                        call("SetFilePointer", h, op.newSize, 0, FILE_BEGIN);
                        await call("SetEndOfFile", h);
                        await call("CloseHandle", h);
                        const key = `c:\\${op.name.toLowerCase()}`;
                        piecewiseKeys.add(key);
                        const cur = (await snapshotVfs(vfs)).get(key)?.bytes;
                        if (cur) {
                            const list = perFileValid.get(key) ?? [];
                            list.push(cur);
                            perFileValid.set(key, list);
                        }
                    }
                } else if (op.kind === "append") {
                    const h = await call("CreateFileA", program.from(`C:\\${op.name}`), GENERIC_WRITE, 0, 0, OPEN_EXISTING, 0x80, 0);
                    if (h !== 0xffffffff) {
                        call("SetFilePointer", h, 0, 0, FILE_END);
                        await writeChunked(h, makePattern(op.tag, op.extra), 1);
                        await call("CloseHandle", h);
                        const key = `c:\\${op.name.toLowerCase()}`;
                        piecewiseKeys.add(key);
                        const cur = (await snapshotVfs(vfs)).get(key)?.bytes;
                        if (cur) {
                            const list = perFileValid.get(key) ?? [];
                            list.push(cur);
                            perFileValid.set(key, list);
                        }
                    }
                } else if (op.kind === "overwrite_piece") {
                    const h = await call("CreateFileA", program.from(`C:\\${op.name}`), GENERIC_WRITE, 0, 0, OPEN_EXISTING, 0x80, 0);
                    if (h !== 0xffffffff) {
                        call("SetFilePointer", h, op.offset, 0, FILE_BEGIN);
                        await writeChunked(h, makePattern(op.tag, op.size), 1);
                        await call("CloseHandle", h);
                        const key = `c:\\${op.name.toLowerCase()}`;
                        piecewiseKeys.add(key);
                        const cur = (await snapshotVfs(vfs)).get(key)?.bytes;
                        if (cur) {
                            const list = perFileValid.get(key) ?? [];
                            list.push(cur);
                            perFileValid.set(key, list);
                        }
                    }
                } else if (op.kind === "move") {
                    if (op.replace) {
                        await call("MoveFileExA", program.from(`C:\\${op.from}`), program.to(`C:\\${op.to}`), MOVEFILE_REPLACE_EXISTING);
                    } else {
                        await call("MoveFileA", program.from(`C:\\${op.from}`), program.to(`C:\\${op.to}`));
                    }
                } else if (op.kind === "delete") {
                    await call("DeleteFileA", program.from(`C:\\${op.name}`));
                } else if (op.kind === "mkdir") {
                    call("CreateDirectoryA", program.from(`C:\\${op.name}`), 0);
                } else if (op.kind === "rmdir") {
                    await call("RemoveDirectoryA", program.from(`C:\\${op.name}`));
                } else if (op.kind === "multi_handle") {
                    const hA = await call("CreateFileA", program.from(`C:\\${op.a}`), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0x80, 0);
                    const hB = await call("CreateFileA", program.from(`C:\\${op.b}`), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0x80, 0);
                    const dA = makePattern(op.tagA, op.sizeA);
                    const dB = makePattern(op.tagB, op.sizeB);
                    if (hA !== 0xffffffff) {
                        await program.write(hA, dA.subarray(0, dA.length >> 1));
                    }
                    if (hB !== 0xffffffff) {
                        await program.write(hB, dB);
                        await call("CloseHandle", hB);
                    }
                    if (hA !== 0xffffffff) {
                        const rest = dA.subarray(dA.length >> 1);
                        await program.write(hA, rest);
                        await call("CloseHandle", hA);
                    }
                }
            }
            await vfs.flushAll();
        } finally {
            recorder.stop();
        }

        const after = await snapshotVfs(vfs);
        for (const [k, v] of after) {
            const list = perFileValid.get(k) ?? [];
            list.push(v.bytes);
            perFileValid.set(k, list);
        }

        // Check every crash point: all non-new, non-piecewise files must match EITHER `before` OR `after`
        for (const point of recorder.points) {
            restoreCrashPoint(point);
            const recovered = await snapshotVfs(await mount());
            let matchesBefore = true;
            let matchesAfter = true;
            const allKeys = new Set([...before.keys(), ...after.keys(), ...recovered.keys()]);
            for (const key of allKeys) {
                const rec = recovered.get(key);
                const bef = before.get(key);
                const aft = after.get(key);
                // Brand new file (absent in before, present in after): allowed to be absent or complete `aft`
                if (!bef && aft) {
                    if (rec && !bytesEqual(rec.bytes, aft.bytes)) {
                        return { ok: false, error: `Brand-new file ${key} torn/incomplete at crash "${point.after}"` };
                    }
                    continue;
                }
                // Piecewise overwritten file: only protected per-file
                if (piecewiseKeys.has(key)) {
                    const valid = perFileValid.get(key) ?? [];
                    const okFile = (!bef && !rec) || (!aft && !rec) || (rec && valid.some(v => bytesEqual(v, rec.bytes)));
                    if (!okFile) {
                        return { ok: false, error: `Piecewise file ${key} corrupted at crash "${point.after}"` };
                    }
                    continue;
                }
                if (!(bef && rec ? bytesEqual(bef.bytes, rec.bytes) : !bef && !rec)) matchesBefore = false;
                if (!(aft && rec ? bytesEqual(aft.bytes, rec.bytes) : !aft && !rec)) matchesAfter = false;
            }
            if (!matchesBefore && !matchesAfter) {
                const fmt = (s: FileSnapshot) => [...s.entries()].map(([k, v]) => `${k}:${v.bytes.length}`).sort().join(", ");
                return {
                    ok: false,
                    error: `Mixed/lost state at crash "${point.after}"!\n  before:    ${fmt(before)}\n  after:     ${fmt(after)}\n  recovered: ${fmt(recovered)}`,
                };
            }
        }

        // Next burst starts from committed `after`
        root = restoreCrashPoint(recorder.points.at(-1)!);
        vfs = await mount();
        attach(vfs);
    }

    return { ok: true };
}

async function shrink(ops: Op[]): Promise<Op[]> {
    let current = ops.slice();
    let changed = true;
    while (changed && current.length > 1) {
        changed = false;
        for (let i = 0; i < current.length; i++) {
            const candidate = current.filter((_, idx) => idx !== i);
            const res = await runSequence(candidate);
            if (!res.ok) {
                current = candidate;
                changed = true;
                break;
            }
        }
    }
    return current;
}

afterAll(() => {
    (globalThis as any).navigator = saved.navigator;
});

test("random saves survive a cut at every step", async () => {
    const prevLevel = Logger.getCategoryLevel(LogCategory.SYSTEM);
    Logger.setLevel(LogLevel.SILENT);
    Logger.setCategoryLevel(LogCategory.SYSTEM, LogLevel.SILENT);
    Logger.setCategoryLevel(LogCategory.KERNEL32, LogLevel.SILENT);
    const seed = Number(process.env.FUZZ_SEED ?? 20261229);
    const count = Number(process.env.FUZZ_COUNT ?? 1_000);
    console.log(`FUZZ_SEED=${seed} FUZZ_COUNT=${count}`);
    const rng = mulberry32(seed);
    const tagBase = { v: 10 };

    try {
        for (let i = 0; i < count; i++) {
            const ops = genOps(rng, tagBase);
            const res = await runSequence(ops);
            if (!res.ok) {
                const minimal = await shrink(ops);
                const minRes = await runSequence(minimal);
                throw new Error(`Fehlgeschlagen bei Folge #${i} (Seed ${seed}):\nMinimal (${minimal.length} Ops): ${JSON.stringify(minimal)}\nFehler: ${minRes.error ?? res.error}`);
            }
        }
    } finally {
        Logger.setCategoryLevel(LogCategory.SYSTEM, prevLevel);
    }
}, 600_000);
