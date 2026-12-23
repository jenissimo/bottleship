/**
 * Compare DirectDraw frames captured at exact present offsets with and without
 * copying the draw geometry. Use a deterministic scene, such as the THPS2 demo
 * title sequence. Set WGB to the local bundle and run in one harness tab.
 */
import { closeHarnessConnection, harness } from "../../harness";

const bundle = process.env.WGB;
if (!bundle) throw new Error("Set WGB to the local DirectDraw bundle");

type Replay = {
    baseSerial: number;
    frames: Array<{ offset: number; presenter: string; sha256: string; width: number; height: number }>;
    differences: number[] | null;
};
type Geometry = { draws: number; indexedDraws: number; invalidRanges: number; packetDraws: number };
const recording = { startSerial: 0, events: [] };
const offsets = [1, 4, 10];

try {
    let reference: Replay | undefined;
    for (const copy of [false, false, true]) {
        const result = await harness().reload().call("setWorkerFlag", "__ddrawRenderWorker", false)
            .openWgb(bundle, { reload: false })
            .tickFrames(180, { park: true }).call("ddrawTransferCensus", "arm", copy)
            .replayFrames(recording, offsets, reference?.frames)
            .call("ddrawTransferCensus", "stop").pause().run();
        const replay = result.named.replayFrames as Replay | undefined;
        const geometry = result.named.ddrawTransferCensus as Geometry | undefined;
        console.log(JSON.stringify({ copy, replay, geometry, error: result.error }));
        if (!result.ok || !geometry?.draws || geometry.invalidRanges ||
            geometry.packetDraws !== (copy ? geometry.draws : 0) ||
            replay?.baseSerial !== 180 || replay.frames.length !== offsets.length ||
            replay.frames.some(frame => frame.presenter !== "ddraw") || replay.differences?.length) {
            throw new Error("DirectDraw geometry replay did not match at each recorded present");
        }
        reference ??= replay;
    }
} finally {
    closeHarnessConnection();
}
