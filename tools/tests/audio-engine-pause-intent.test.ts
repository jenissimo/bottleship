import test from "node:test";
import assert from "node:assert/strict";
import { AudioEngine } from "../../src/audio/audio-engine";
import fs from "node:fs";

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
}

function mockedEngine(initialState = "suspended") {
    const engine = new AudioEngine();
    const calls = { resume: 0, suspend: 0, ready: 0, messages: [] as unknown[] };
    const context = {
        state: initialState,
        async resume() { calls.resume++; this.state = "running"; },
        async suspend() { calls.suspend++; this.state = "suspended"; },
    };
    Object.assign(engine, {
        context, ensureContext: () => context,
        ensureReady: async () => { calls.ready++; },
        node: { port: { postMessage: (message: unknown) => calls.messages.push(message) } },
    });
    return { engine, context, calls, paused: () => (engine as unknown as { userPaused: boolean }).userPaused };
}

test("an interrupted WebKit audio context can resume without clearing manual pause", async () => {
    const { engine, calls, context } = mockedEngine("interrupted");
    await engine.resumeIfNotPaused();
    assert.equal(context.state, "running");
    assert.equal(calls.resume, 1);
    await engine.pause();
    context.state = "interrupted";
    await engine.resumeIfNotPaused();
    assert.equal(calls.resume, 1);
    await engine.resume();
    assert.equal(calls.resume, 2);
    assert.equal(context.state, "running");
});

test("returning to a visible page recovers an interrupted clock without starting new audio", async () => {
    const { engine, calls, context } = mockedEngine("interrupted");
    const doc = Object.assign(new EventTarget(), { hidden: true });
    const page = new EventTarget();
    const descriptors = ["window", "document"].map(key => Object.getOwnPropertyDescriptor(globalThis, key));
    try {
        Object.defineProperty(globalThis, "window", { value: page, configurable: true });
        Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
        engine.armAutoResume();
        doc.dispatchEvent(new Event("visibilitychange"));
        assert.equal(calls.resume, 0);
        doc.hidden = false;
        doc.dispatchEvent(new Event("visibilitychange"));
        assert.equal(calls.resume, 1);
        assert.equal(context.state, "running");
        page.dispatchEvent(new Event("pageshow"));
        assert.equal(calls.resume, 1);
        await engine.pause();
        context.state = "interrupted";
        page.dispatchEvent(new Event("pageshow"));
        assert.equal(calls.resume, 1);
        Object.assign(engine, { context: null, userPaused: false });
        doc.dispatchEvent(new Event("visibilitychange"));
        assert.equal(calls.resume, 1);
    } finally {
        ["window", "document"].forEach((key, index) => {
            const saved = descriptors[index];
            if (saved) Object.defineProperty(globalThis, key, saved);
            else Reflect.deleteProperty(globalThis, key);
        });
    }
});

test("a gesture retries resume while a pre-gesture request is pending", async () => {
    const engine = new AudioEngine();
    let finishFirst!: () => void;
    let resumes = 0;
    let ready = 0;
    const context = {
        state: "suspended",
        resume() {
            resumes++;
            if (resumes === 1) return new Promise<void>(resolve => { finishFirst = resolve; });
            this.state = "running";
            return Promise.resolve();
        },
    };
    Object.assign(engine, { ensureContext: () => context, ensureReady: async () => { ready++; } });
    const first = engine.resume();
    const second = engine.resume();
    assert.equal(resumes, 2);
    await second;
    assert.equal(ready, 1);
    finishFirst();
    await first;
});

test("running-context requests share source restoration", async () => {
    const engine = new AudioEngine();
    let finishReady!: () => void;
    let ready = 0;
    Object.assign(engine, {
        ensureContext: () => ({ state: "running" }),
        ensureReady: () => { ready++; return new Promise<void>(resolve => { finishReady = resolve; }); },
    });
    const first = engine.resume();
    const second = engine.resume();
    assert.equal(ready, 1);
    finishReady();
    await Promise.all([first, second]);
});

test("automatic registration and gesture unlocks preserve harness pause; explicit resume works", async () => {
    const { engine, context, calls, paused } = mockedEngine("running");
    await engine.pause();
    // React can still think running: these are the App's automatic calls.
    await engine.resumeIfNotPaused();
    await engine.registerBuffer(7, new SharedArrayBuffer(64));
    await engine.resumeIfNotPaused();
    assert.equal(paused(), true);
    assert.equal(context.state, "suspended");
    assert.equal(calls.resume, 0);
    assert.equal((calls.messages).length, 1);
    await engine.resume();
    assert.equal(paused(), false);
    assert.equal(context.state, "running");
    assert.equal(calls.resume, 1);
});

test("automatic unlock still retries a pending autoplay resume when not paused", async () => {
    const { engine, context, calls } = mockedEngine();
    const pending = deferred();
    context.resume = async () => {
        calls.resume++;
        if (calls.resume === 1) await pending.promise;
        context.state = "running";
    };
    const first = engine.resumeIfNotPaused();
    await engine.resumeIfNotPaused();
    assert.equal(calls.resume, 2);
    pending.resolve();
    await first;
    assert.equal(context.state, "running");
});

test("late browser resume completion cannot undo a later pause", async () => {
    const { engine, context, calls, paused } = mockedEngine();
    const pending = deferred();
    context.resume = async () => {
        calls.resume++;
        await pending.promise;
        context.state = "running";
    };
    const automatic = engine.resumeIfNotPaused();
    await engine.pause();
    pending.resolve();
    await automatic;
    assert.equal(paused(), true);
    assert.equal(context.state, "suspended");
    assert.equal(calls.suspend, 1);
    assert.equal(calls.ready, 0);
});

function streamingEngine() {
    const mock = mockedEngine("interrupted");
    const { engine, context } = mock;
    const statuses: string[] = [];
    engine.onStatusChange = (_, status) => statuses.push(status);
    const node = { gain: { value: 0 }, pan: { value: 0 }, connect() { return this; }, disconnect() {} };
    Object.assign(context, {
        createMediaElementSource: () => node, createGain: () => node, createStereoPanner: () => node,
    });
    const element = Object.assign(new EventTarget(), {
        paused: true,
        pause() { this.paused = true; },
        async play() { this.paused = false; },
    });
    const saved = Object.getOwnPropertyDescriptor(globalThis, "Audio");
    Object.defineProperty(globalThis, "Audio", { value: function () { return element; }, configurable: true });
    return {
        ...mock, element, statuses,
        start: () => engine.playEncoded({ id: 42, data: new Uint8Array(8), volume: 1, stream: true }),
        dispose() {
            if (saved) Object.defineProperty(globalThis, "Audio", saved);
            else Reflect.deleteProperty(globalThis, "Audio");
            engine.stop(42);
        },
    };
}

for (const stage of ["resume", "play", "abort"] as const) {
    test(`stream startup preserves a manual pause during ${stage} until explicit resume`, async () => {
        const { engine, context, calls, paused, element, statuses, start, dispose } = streamingEngine();
        const entered = deferred(), release = deferred();
        context.resume = async () => {
            if (++calls.resume === 1 && stage === "resume") {
                entered.resolve();
                await release.promise;
            }
            context.state = "running";
        };
        let plays = 0;
        element.play = async () => {
            if (++plays === 1 && stage !== "resume") {
                // A browser may mark the element active before play() settles.
                if (stage === "abort") element.paused = false;
                entered.resolve();
                await release.promise;
                if (stage === "abort" && element.paused) throw new DOMException("Paused", "AbortError");
            }
            element.paused = false;
        };
        try {
            const starting = start();
            await entered.promise;
            await engine.pause();
            release.resolve();
            await starting;
            await engine.resumeIfNotPaused();
            assert.equal(paused(), true);
            assert.equal(context.state, "suspended");
            assert.equal(element.paused, true);
            assert.equal(plays, stage === "resume" ? 0 : 1);
            assert.deepEqual(statuses, []);
            await engine.resume();
            assert.equal(context.state, "running");
            assert.equal(element.paused, false);
            assert.equal(plays, stage === "resume" ? 1 : 2);
            assert.deepEqual(statuses, ["started"]);
            await engine.pause();
            await engine.resume();
            assert.deepEqual(statuses, ["started"]);
        } finally {
            release.resolve();
            dispose();
        }
    });
}

for (const pending of ["context resume", "next play", "late success"] as const) {
    test(`a stale play completion cannot discard the stream during ${pending}`, async () => {
        const { engine, context, element, statuses, start, dispose } = streamingEngine();
        const first = deferred(), settle = deferred(), retry = deferred(), ready = deferred();
        let plays = 0;
        element.play = async () => {
            element.paused = false;
            if (++plays === 1) {
                first.resolve();
                await settle.promise;
                if (pending !== "late success") throw new DOMException("Paused", "AbortError");
                return;
            }
            retry.resolve();
            await ready.promise;
        };
        try {
            const starting = start();
            await first.promise;
            await engine.pause();
            assert.equal(element.paused, true);
            if (pending !== "next play") {
                context.resume = async () => {
                    retry.resolve();
                    await ready.promise;
                    context.state = "running";
                };
            }
            const resuming = engine.resume();
            await retry.promise;
            settle.resolve();
            await starting;
            assert.deepEqual(statuses, []);
            ready.resolve();
            await resuming;
            assert.equal(plays, 2);
            assert.equal(element.paused, false);
            assert.deepEqual(statuses, ["started"]);
        } finally {
            settle.resolve();
            ready.resolve();
            dispose();
        }
    });
}

test("a new unpause retries the stream while gesture restoration is pending", async () => {
    const { engine, context, element, statuses, start, dispose } = streamingEngine();
    const playing = deferred(), settle = deferred();
    let plays = 0;
    element.play = async () => {
        element.paused = false;
        if (++plays === 2) {
            playing.resolve();
            await settle.promise;
            throw new DOMException("Paused", "AbortError");
        }
    };
    try {
        await start();
        await engine.pause();
        // The context stayed suspended on the UI request. A later gesture
        // starts its own restore outside the serialized pause/resume calls.
        context.resume = async () => {};
        await engine.resume();
        assert.equal(context.state, "suspended");
        context.resume = async () => { context.state = "running"; };
        const gesture = engine.resumeIfNotPaused();
        await playing.promise;
        await engine.pause();
        const resumed = engine.resume();
        settle.resolve();
        await Promise.all([gesture, resumed]);
        assert.equal(plays, 3);
        assert.equal(element.paused, false);
        assert.deepEqual(statuses, ["started"]);
    } finally {
        settle.resolve();
        dispose();
    }
});

test("a startup AbortError without a pause still reports a media failure", async () => {
    const { element, statuses, start, dispose } = streamingEngine();
    element.play = async () => { throw new DOMException("Load interrupted", "AbortError"); };
    try {
        await start();
        assert.deepEqual(statuses, ["error"]);
    } finally {
        dispose();
    }
});

test("pending buffer registration completes without clearing a later pause", async () => {
    const { engine, context, calls, paused } = mockedEngine("running");
    const ready = deferred();
    Object.assign(engine, { ensureReady: () => ready.promise });
    const registration = engine.registerBuffer(9, new SharedArrayBuffer(64));
    await engine.pause();
    ready.resolve();
    await registration;
    await engine.resumeIfNotPaused();
    assert.equal((calls.messages).length, 1);
    assert.equal(calls.resume, 0);
    assert.equal(context.state, "suspended");
    assert.equal(paused(), true);
});

test("pause during ensureReady leaves encoded restoration queued for explicit resume", async () => {
    const { engine, context, paused } = mockedEngine("running");
    const ready = deferred();
    let plays = 0;
    const source = { paused: true, async play() { plays++; this.paused = false; }, pause() { this.paused = true; } };
    const pausedIds = new Set([11]);
    Object.assign(engine, {
        ensureReady: () => ready.promise,
        encodedSources: new Map([[11, { element: source }]]), pausedEncodedSources: pausedIds,
    });
    const automatic = engine.resumeIfNotPaused();
    await engine.pause();
    ready.resolve();
    await automatic;
    assert.equal(plays, 0);
    assert.equal(pausedIds.has(11), true);
    assert.equal(paused(), true);
    assert.equal(context.state, "suspended");
    await engine.resume();
    assert.equal(plays, 1);
    assert.equal(pausedIds.size, 0);
});

test("pause during pending encoded play re-pauses it and retains remaining sources", async () => {
    const { engine, context, paused } = mockedEngine("running");
    const playing = deferred(), entered = deferred();
    let secondPlays = 0;
    const first = { paused: true, async play() { entered.resolve(); await playing.promise; this.paused = false; }, pause() { this.paused = true; } };
    const second = { paused: true, async play() { secondPlays++; this.paused = false; }, pause() { this.paused = true; } };
    const pausedIds = new Set([1, 2]);
    Object.assign(engine, { encodedSources: new Map([[1, { element: first }], [2, { element: second }]]), pausedEncodedSources: pausedIds });
    const automatic = engine.resumeIfNotPaused();
    await entered.promise;
    await engine.pause();
    playing.resolve();
    await automatic;
    assert.equal(first.paused, true);
    assert.equal(secondPlays, 0);
    assert.deepEqual([...pausedIds], [1, 2]);
    assert.equal(paused(), true);
    assert.equal(context.state, "suspended");
    await engine.resume();
    assert.equal(secondPlays, 1);
    assert.equal(pausedIds.size, 0);
});

test("App automatic calls use guarded unlock; explicit pause/resume goes only through AudioPauseSync", () => {
    const app = fs.readFileSync(new URL("../../src/app/App.tsx", import.meta.url), "utf8");
    assert.equal(app.match(/audioEngine\?\.resumeIfNotPaused\(\)/g)?.length, 4);
    assert.equal(app.match(/audioEngine\?\.resume\(\)/g)?.length ?? 0, 0);
    assert.equal(app.match(/audioEngine\??\.(pause|resume)\(\)/g)?.length ?? 0, 0);
    // UI button + the worker's guest_pause_state: one writer, so no double suspend/resume race.
    assert.equal(app.match(/audioPauseSync\?\.set\(/g)?.length, 2);
});

test("automatic unlock during pending suspend cannot clear pause intent", async () => {
    const { engine, context, calls, paused } = mockedEngine("running");
    const suspended = deferred();
    context.suspend = async () => { calls.suspend++; await suspended.promise; context.state = "suspended"; };
    const pause = engine.pause();
    await engine.resumeIfNotPaused();
    assert.equal(paused(), true);
    assert.equal(calls.resume, 0);
    suspended.resolve();
    await pause;
    assert.equal(context.state, "suspended");
});

test("explicit resume waits for an in-flight suspend before reopening context", async () => {
    const { engine, context, calls, paused } = mockedEngine("running");
    const suspended = deferred();
    context.suspend = async () => { calls.suspend++; await suspended.promise; context.state = "suspended"; };
    const pause = engine.pause();
    const resume = engine.resume();
    suspended.resolve();
    await Promise.all([pause, resume]);
    assert.equal(paused(), false);
    assert.equal(context.state, "running");
    assert.equal(calls.resume, 1);
});

test("gesture unlock listens for activation-triggering touch ends and only resumes when not paused", async () => {
    const listeners = new Map<string, () => void>();
    const g = globalThis as { window?: unknown };
    const hadWindow = "window" in g;
    const previous = g.window;
    g.window = { addEventListener: (type: string, fn: () => void) => { listeners.set(type, fn); } };
    try {
        const engine = new AudioEngine();
        let automatic = 0;
        let explicit = 0;
        Object.assign(engine, {
            resumeIfNotPaused: async () => { automatic++; },
            resume: async () => { explicit++; },
        });
        engine.armAutoResume();
        for (const type of ["pointerdown", "pointerup", "touchstart", "touchend", "mousedown", "keydown"]) {
            assert.ok(listeners.has(type), type);
        }
        listeners.get("touchend")!();
        assert.equal(automatic, 1);
        assert.equal(explicit, 0);
    } finally {
        if (hadWindow) g.window = previous; else delete g.window;
    }
});

test("a running context retries an autoplay-blocked stream on a gesture and reports one start", async () => {
    const { engine, context, element, statuses, start, dispose } = streamingEngine();
    const page = new EventTarget();
    const saved = Object.getOwnPropertyDescriptor(globalThis, "window");
    let plays = 0;
    element.play = async () => {
        if (++plays < 3) throw new DOMException("Activation required", "NotAllowedError");
        element.paused = false;
    };
    try {
        Object.defineProperty(globalThis, "window", { value: page, configurable: true });
        engine.armAutoResume();
        await start();
        assert.equal(context.state, "running");
        assert.deepEqual(statuses, []);
        for (const event of ["pointerdown", "pointerup", "keydown"]) {
            page.dispatchEvent(new Event(event));
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        assert.equal(plays, 3);
        assert.equal(element.paused, false);
        assert.deepEqual(statuses, ["started"]);
    } finally {
        if (saved) {
            Object.defineProperty(globalThis, "window", saved);
        } else {
            Reflect.deleteProperty(globalThis, "window");
        }
        dispose();
    }
});

test("the second pass reports one remaining pass and ends once after resume", async () => {
    const payload = { id: 42, data: new Uint8Array(8), volume: 1, stream: true, loopRestartMs: 0 };
    const original = streamingEngine();
    let remaining = 2;
    let ended = 0;
    try {
        original.engine.onPosition = (_, frames, passes) => {
            if (passes !== undefined) remaining = passes;
            if (passes === 1) assert.equal(frames, 0);
        };
        original.engine.onEnded = () => { ended++; };
        await original.engine.playEncoded({ ...payload, loopCount: 2 });
        original.element.dispatchEvent(new Event("ended"));
        assert.equal(remaining, 1);
        assert.equal(ended, 0);
    } finally { original.dispose(); }

    const restored = streamingEngine();
    try {
        restored.engine.onEnded = id => { assert.equal(id, 42); ended++; };
        await restored.engine.playEncoded({ ...payload, loopCount: remaining });
        restored.element.dispatchEvent(new Event("ended"));
        assert.equal(ended, 1);
    } finally { restored.dispose(); }
});

test("volume changes during a pass transition preserve EOS and explicit resets tag new reports", async () => {
    const { engine, element, dispose } = streamingEngine();
    const reports: unknown[] = [];
    let ended = 0;
    try {
        engine.onPosition = (_, __, passes, generation) => reports.push([passes, generation]);
        engine.onEnded = () => { ended++; };
        await engine.playEncoded({ id: 42, data: new Uint8Array(8), volume: 1, stream: true, loopCount: 2, generation: 1 });
        element.dispatchEvent(new Event("ended"));
        engine.update({ id: 42, volume: 0.5 });
        assert.equal(ended, 0);
        element.dispatchEvent(new Event("ended"));
        assert.equal(ended, 1);
        assert.deepEqual(reports.at(-1), [1, 1]);
    } finally { dispose(); }

    const next = streamingEngine();
    try {
        next.engine.onPosition = (_, __, passes, generation) => reports.push([passes, generation]);
        await next.start();
        next.engine.update({ id: 42, loopCount: 3, generation: 2 });
        next.element.dispatchEvent(new Event("ended"));
        assert.deepEqual(reports.at(-1), [2, 2]);
    } finally { next.dispose(); }
});

test("a loop reset while audio is initializing reaches the first position report", async () => {
    const { engine, element, dispose } = streamingEngine();
    const ready = deferred();
    const reports: unknown[] = [];
    let ended = 0;
    try {
        Object.assign(engine, { ensureReady: () => ready.promise });
        engine.onPosition = (_, __, passes, generation) => reports.push([passes, generation]);
        engine.onEnded = () => { ended++; };
        const start = engine.playEncoded({ id: 42, data: new Uint8Array(8), volume: 1, stream: true, loopCount: 2, generation: 1 });
        engine.update({ id: 42, loopCount: 3, generation: 2 });
        engine.update({ id: 42, volume: 0.5 });
        ready.resolve();
        await start;
        element.dispatchEvent(new Event("ended"));
        assert.deepEqual(reports.at(-1), [2, 2]);
        element.dispatchEvent(new Event("ended"));
        assert.equal(ended, 0);
        element.dispatchEvent(new Event("ended"));
        assert.equal(ended, 1);
    } finally { dispose(); }
});

test("stopping an encoded stream before readiness cancels its pending start", async () => {
    const { engine, start, statuses, dispose } = streamingEngine();
    const ready = deferred();
    try {
        Object.assign(engine, { ensureReady: () => ready.promise });
        const pending = start();
        engine.stop(42);
        ready.resolve();
        await pending;
        assert.deepEqual(statuses, []);
    } finally { dispose(); }
});

for (const stage of ["ready", "resume", "play", "abort"] as const) {
    test(`a guest pause during ${stage} keeps the starting stream silent until the guest resumes it`, async () => {
        const { engine, context, calls, element, statuses, start, dispose } = streamingEngine();
        const entered = deferred(), release = deferred();
        if (stage === "ready") {
            Object.assign(engine, { ensureReady: () => { entered.resolve(); return release.promise; } });
        }
        context.resume = async () => {
            if (++calls.resume === 1 && stage === "resume") { entered.resolve(); await release.promise; }
            context.state = "running";
        };
        let plays = 0;
        element.play = async () => {
            plays++;
            element.paused = false;
            if (plays > 1 || (stage !== "play" && stage !== "abort")) return;
            entered.resolve();
            await release.promise;
            if (stage === "abort") throw new DOMException("Paused", "AbortError");
        };
        try {
            const starting = start();
            await entered.promise;
            engine.pauseSource(42);
            release.resolve();
            await starting;
            assert.equal(element.paused, true);
            assert.deepEqual(statuses, []);
            const before = plays;
            await engine.pause();
            await engine.resume();
            assert.equal(plays, before, "the host's resume does not undo the guest's pause");
            engine.resumeSource(42);
            await new Promise(resolve => setTimeout(resolve, 0));
            assert.equal(element.paused, false);
            assert.deepEqual(statuses, ["started"]);
        } finally {
            release.resolve();
            dispose();
        }
    });
}

test("a guest resume while the host is paused waits for the host", async () => {
    const { engine, element, start, dispose } = streamingEngine();
    try {
        await start();
        engine.pauseSource(42);
        await engine.pause();
        engine.resumeSource(42);
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(element.paused, true);
        await engine.resume();
        assert.equal(element.paused, false);
    } finally { dispose(); }
});

test("a new start is not held by the pause of the previous one", async () => {
    const { engine, element, start, dispose } = streamingEngine();
    try {
        await start();
        engine.pauseSource(42);
        assert.equal(element.paused, true);
        await start();
        assert.equal(element.paused, false);
    } finally { dispose(); }
});

for (const stage of ["ready", "metadata"] as const) {
    test(`a seek before ${stage} is where the stream starts, and its loop still restarts at the old origin`, async () => {
        const { engine, element, dispose } = streamingEngine();
        const ready = deferred();
        const media = Object.assign(element, { currentTime: 0, readyState: 0 });
        const saved = Object.getOwnPropertyDescriptor(globalThis, "HTMLMediaElement");
        Object.defineProperty(globalThis, "HTMLMediaElement", { value: { HAVE_NOTHING: 0, HAVE_METADATA: 1 }, configurable: true });
        try {
            if (stage === "ready") Object.assign(engine, { ensureReady: () => ready.promise });
            const starting = engine.playEncoded({
                id: 42, data: new Uint8Array(8), volume: 1, stream: true, loopCount: 2, startOffsetMs: 1000,
            });
            if (stage === "ready") engine.seekSource(42, 5000);
            ready.resolve();
            await starting;
            if (stage === "metadata") engine.seekSource(42, 5000);
            element.dispatchEvent(new Event("loadedmetadata"));
            assert.equal(media.currentTime, 5);
            element.dispatchEvent(new Event("ended"));
            assert.equal(media.currentTime, 1);
        } finally {
            if (saved) Object.defineProperty(globalThis, "HTMLMediaElement", saved);
            else Reflect.deleteProperty(globalThis, "HTMLMediaElement");
            dispose();
        }
    });
}

test("changes made while a sound is being decoded reach it", async () => {
    const { engine, calls } = mockedEngine("running");
    const decoded = deferred();
    Object.assign(engine, {
        decodeWithCache: async () => { await decoded.promise; return { data: new Float32Array(4), channels: 1, sampleRate: 22050 }; },
    });
    const playing = engine.playEncoded({ id: 7, data: new Uint8Array(8), volume: 1 });
    await Promise.resolve();
    engine.update({ id: 7, volume: 0.25, playbackRateHz: 11025 });
    engine.pauseSource(7);
    decoded.resolve();
    await playing;
    const [play, pause] = calls.messages.slice(-2) as Array<{ type: string; volume?: number; playbackRate?: number }>;
    assert.deepEqual([play!.type, play!.volume, play!.playbackRate, pause!.type], ["play", 0.25, 0.5, "pause"]);
});

test("what the guest asks before the worklet is ready arrives behind the start it concerns", async () => {
    const engine = new AudioEngine();
    const ready = deferred();
    const messages: string[] = [];
    const internals = engine as unknown as { node: unknown; ready: Promise<void> | null };
    engine.stop(1);
    assert.equal(internals.ready, null, "a stop alone does not create the audio context");
    internals.ready = ready.promise.then(() => {
        internals.node = { port: { postMessage: (message: { type: string; id: number }) => messages.push(`${message.type} ${message.id}`) } };
    });
    const sample = (id: number) => ({ id, data: new Float32Array(4), channels: 1, sampleRate: 22050, volume: 1 });
    const pending = [engine.play(sample(1)), engine.play(sample(2)), engine.registerBuffer(3, new SharedArrayBuffer(64))];
    engine.stop(1);
    engine.update({ id: 2, volume: 0.5 });
    engine.unregisterBuffer(3);
    ready.resolve();
    await Promise.all(pending);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(messages, ["play 1", "play 2", "register 3", "stop 1", "update 2", "unregister 3"]);
});

for (const stage of ["resume", "play"] as const) {
    test(`a finite stream finishes once if autoplay blocks ${stage} and never replays after unlock`, async () => {
        const { engine, context, element, statuses, start, dispose } = streamingEngine();
        const blocked = deferred();
        let ends = 0;
        engine.onEnded = id => { assert.equal(id, 42); ends++; };
        Object.assign(element, { duration: 0.015, currentTime: 0 });
        if (stage === "resume") context.resume = async () => { await blocked.promise; context.state = "running"; };
        else element.play = async () => { throw new DOMException("Activation required", "NotAllowedError"); };
        try {
            const request = start();
            for (let i = 0; i < 30 && !ends; i++) await new Promise(resolve => setTimeout(resolve, 10));
            assert.equal(ends, 1);
            blocked.resolve();
            await request;
            await engine.resume();
            assert.equal(element.paused, true);
            assert.deepEqual(statuses, []);
            assert.equal(ends, 1);
        } finally {
            blocked.resolve();
            dispose();
        }
    });
}

test("a guest pause keeps an autoplay-blocked stream alive until playback can start", async () => {
    const { engine, element, statuses, start, dispose } = streamingEngine();
    let ends = 0;
    engine.onEnded = () => ends++;
    Object.assign(element, { duration: 0.01, currentTime: 0 });
    element.play = async () => { throw new DOMException("Activation required", "NotAllowedError"); };
    try {
        await start();
        engine.pauseSource(42);
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.equal(ends, 0);
        element.play = async () => { element.paused = false; };
        engine.resumeSource(42);
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.equal(ends, 0);
        assert.deepEqual(statuses, ["started"]);
    } finally { dispose(); }
});
