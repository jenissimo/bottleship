import { closeHarnessConnection, harness } from "../../harness";

const bundle = process.env.WGB;
if (!bundle) throw new Error("Set WGB to a DirectDraw bundle that presents 180 frames");

try {
    const result = await harness().reload()
        .call("setWorkerFlag", "__ddrawRenderWorker", false)
        .openWgb(bundle, { reload: false })
        .tickFrames(180, { park: true }).call("ddrawRenderPacketProbe").logs(35).pause().run();
    const sample = result.named.ddrawRenderPacketProbe as { inside: number[]; outside: number[];
        metrics: { drawReq: number; drawIndexedReq: number; skipBadRange: number; skipNoRT: number };
        rejectedReleasedBacking: boolean; keyedInside: number[]; keyedOutside: number[]; mipPixel: number[];
        frontProbe: { reseededOutside: number[]; fencedPixel: number[];
            occluded: number[]; passedDepth: number[]; stencilRejected: number[]; singleLevelMipPixel: number[];
            stats: { invalidations: number; gpuSnapshots: number; importedScenes: number;
                depthTransfers: number; stencilTransfers: number; error: string | null } };
    } | undefined;
    console.log(JSON.stringify({ sample, error: result.error }));
    if (!result.ok || !sample || sample.inside.join() !== "255,0,0,255" ||
        sample.outside.join() !== "0,0,255,255" || !sample.rejectedReleasedBacking ||
        sample.keyedInside.join() !== "255,0,0,255" || sample.keyedOutside.join() !== "0,255,0,255" ||
        sample.mipPixel.join() !== "255,255,0,255" ||
        sample.frontProbe.singleLevelMipPixel.join() !== "0,255,0,255" ||
        sample.frontProbe.reseededOutside.join() !== "0,0,255,255" || sample.frontProbe.fencedPixel.join() !== "255,0,0,255" ||
        sample.frontProbe.stats.invalidations < 1 || sample.frontProbe.stats.gpuSnapshots < 1 ||
        sample.frontProbe.stats.importedScenes !== 0 || sample.frontProbe.stats.error !== null ||
        sample.frontProbe.occluded.join() !== "0,0,255,255" || sample.frontProbe.passedDepth.join() !== "255,0,0,255" ||
        sample.frontProbe.stencilRejected.join() !== "0,0,255,255" ||
        sample.frontProbe.stats.depthTransfers !== 1 || sample.frontProbe.stats.stencilTransfers !== 1 ||
        sample.metrics.drawReq !== 1 || sample.metrics.drawIndexedReq !== 1 ||
        sample.metrics.skipBadRange || sample.metrics.skipNoRT) {
        console.log(JSON.stringify(result.named.logs));
        throw new Error("DirectDraw packet probe failed");
    }
} finally {
    closeHarnessConnection();
}
