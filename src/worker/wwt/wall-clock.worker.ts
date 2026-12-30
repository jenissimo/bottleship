import { HeatRecording, type HeatSource } from "./heat-sampler";
import { publishWwtWallTick } from "./wall-clock-tick";

interface ClockControl {
    buffer: SharedArrayBuffer;
    address: number;
}

/** What to look at. Nothing stops the recording. */
interface HeatControl { heat?: HeatSource }

// @transient(this dedicated ticker worker owns one CPU clock until disposal)
let cell: Uint32Array;
// @transient(ticker epoch replaced on each clock reset command)
let origin = 0;
// @transient(ticker interval cleared on pause and released with worker termination)
let interval: ReturnType<typeof setInterval> | undefined;
// @transient(one recording, dropped once it is sent or stopped)
let recording: HeatRecording | undefined;

function update(): void {
    publish();
    const heat = recording?.poll();
    if (!heat) return;
    recording = undefined;
    self.postMessage({ heat });
}

function publish(): void {
    // The tick first: when this thread is stopped between the two, the others go on with the tick, and it is not ahead.
    const published = Atomics.load(cell, 0);
    const elapsed = performance.now() - origin;
    if (published > elapsed) origin -= published - elapsed;
    else publishWwtWallTick(cell, elapsed);
}

self.onmessage = ({ data }: MessageEvent<ClockControl | HeatControl | "reset" | "resume" | "pause">) => {
    if (typeof data !== "string" && !("buffer" in data)) {
        recording = data.heat && new HeatRecording(data.heat, publish);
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
