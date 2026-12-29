import { HeatSampler, type HeatSource } from "./heat-sampler";
import { publishWwtWallTick } from "./wall-clock-tick";

interface ClockControl {
    buffer: SharedArrayBuffer;
    address: number;
}

// @transient(this dedicated ticker worker owns one CPU clock until disposal)
let cell: Uint32Array;
// @transient(ticker epoch replaced on each clock reset command)
let origin = 0;
// @transient(ticker interval cleared on pause and released with worker termination)
let interval: ReturnType<typeof setInterval> | undefined;

// @transient(counts of one recording, sent and dropped on request)
let heat: HeatSampler | undefined;

function update(): void {
    heat?.sample();
    const elapsed = performance.now() - origin;
    const published = Atomics.load(cell, 0);
    if (published > elapsed) origin -= published - elapsed;
    else publishWwtWallTick(cell, elapsed);
}

self.onmessage = ({ data }: MessageEvent<ClockControl | { heat: HeatSource } | "reset" | "resume" | "pause" | "heat">) => {
    if (typeof data !== "string" && "heat" in data) heat = new HeatSampler(data.heat);
    else if (data === "heat") {
        const { called, returned, edges, idle, unknown } = heat!;
        self.postMessage({ heat: { called: [...called], returned: [...returned], edges: [...edges], idle, unknown } });
        heat = undefined;
    } else if (typeof data !== "string" || data === "reset") {
        if (data !== "reset") cell = new Uint32Array(data.buffer, data.address, 1);
        origin = performance.now();
        Atomics.store(cell, 0, 0);
        self.postMessage("ready");
    } else if (data === "resume") {
        update();
        interval ??= setInterval(update, 1);
    } else {
        clearInterval(interval);
        interval = undefined;
    }
};
export {};
