import { publishWwtWallTick } from "./wall-clock-tick";

interface ClockControl {
    buffer: SharedArrayBuffer;
    address: number;
    origin: number;
}

// @transient(this dedicated ticker worker owns one CPU clock until disposal)
let cell: Uint32Array;
// @transient(ticker epoch replaced on each clock reset command)
let origin = 0;
// @transient(ticker interval cleared on pause and released with worker termination)
let interval: ReturnType<typeof setInterval> | undefined;

function update(): void {
    publishWwtWallTick(cell, performance.now() - origin);
}

self.onmessage = ({ data }: MessageEvent<ClockControl | { origin: number } | "resume" | "pause">) => {
    if (typeof data !== "string") {
        if ("buffer" in data) cell = new Uint32Array(data.buffer, data.address, 1);
        origin = data.origin - performance.timeOrigin;
        Atomics.store(cell, 0, 0);
        update();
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
