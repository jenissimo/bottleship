/**
 * P4 acceptance check for the DDraw/D3D7 library. Set WGB_ROOT to the directory
 * containing the demo bundles. Pass bundle filenames to run a subset or a full
 * local edition. DDRAW_CENSUS_MS sets the observation window per bundle.
 * Set DDRAW_CENSUS_FRAMES to record geometry after 180 warm-up presents.
 * Set DDRAW_CENSUS_COPY_GEOMETRY=1 to render those draws from owned packets.
 * Set DDRAW_CENSUS_RENDER_WORKER=1 to replay those packets on the shared worker.
 * Set DDRAW_CENSUS_COMPARE_PIXELS=1 to require exact last-target pixels.
 * Set DDRAW_CENSUS_LIVE=1 to route scenes through the shared worker.
 * Set DDRAW_CENSUS_WORKER_PRESENT=1 to require its fullscreen scanout path.
 */
import { closeHarnessConnection, harness } from "../../harness";

const library = [
    "porsche-unleashed-demo.wgb", "starwars-racer-demo.wgb", "starcraft_demo.wgb",
    "worms-armageddon-demo.wgb", "worms-world-party-demo.wgb", "homm3_demo.wgb",
    "d2_demo.wgb", "kknd2-demo.wgb", "cossacks-european-wars-demo.wgb",
    "airfix-dogfighter-demo.wgb", "re-volt-demo.wgb", "thps2-demo.wgb",
    "harry-potter-demo.wgb", "thief-gold-demo.wgb", "system-shock2-demo.wgb",
];
const root = process.env.WGB_ROOT;
const duration = Number(process.env.DDRAW_CENSUS_MS ?? "15000");
const geometryFrames = Number(process.env.DDRAW_CENSUS_FRAMES ?? "0");
const comparePixels = process.env.DDRAW_CENSUS_COMPARE_PIXELS === "1";
const workerPresent = process.env.DDRAW_CENSUS_WORKER_PRESENT === "1";
const live = workerPresent || process.env.DDRAW_CENSUS_LIVE === "1";
const worker = live || comparePixels || process.env.DDRAW_CENSUS_RENDER_WORKER === "1";
const copyGeometry = worker || process.env.DDRAW_CENSUS_COPY_GEOMETRY === "1";
if (copyGeometry && !geometryFrames) throw new Error("Set DDRAW_CENSUS_FRAMES to replay owned geometry");
if (!Number.isSafeInteger(geometryFrames) || geometryFrames < 0 || geometryFrames > 10000) {
    throw new Error("DDRAW_CENSUS_FRAMES must be between 0 and 10000");
}
if (!root) throw new Error("Set WGB_ROOT to the local bundle directory");
if (!Number.isFinite(duration) || duration <= 0 || duration > 90_000) {
    throw new Error("DDRAW_CENSUS_MS must be between 1 and 90000");
}

interface LedgerRow { decisions: number; disagree: number }
interface Ledger {
    memoHit: LedgerRow;
    gpuLatest: LedgerRow;
    cpuLatest: LedgerRow;
    disagree: number;
}

let decisions = 0;
let disagreements = 0;
const noCoverage: string[] = [];
const bundles = process.argv.length > 2 ? process.argv.slice(2) : library;
try {
    for (const bundle of bundles) {
        const scenario = harness().reload()
            .call("setWorkerFlag", "__ddrawRenderWorker", false)
            .call("setWorkerFlag", "__ddrawWorkerScanout", workerPresent)
            .call("setWorkerFlag", "__ddrawLedgerAuthority", true)
            .openWgb(`${root.replace(/[\\/]$/, "")}/${bundle}`, { reload: false });
        if (geometryFrames) {
            scenario.tickFrames(180, { park: true })
                .call("ddrawTransferCensus", "arm", copyGeometry, live ? "live" : worker)
                .tickFrames(geometryFrames, { park: true })
                .call("ddrawTransferCensus", "stop", comparePixels);
        } else {
            scenario.sleep(duration);
        }
        const result = await scenario.call("ddrawLedgerCensus").call("readbackStats")
            .state(["screen"]).pause().run();
        const ledger = result.named.ddrawLedgerCensus as Ledger | undefined;
        const count = ledger ? ledger.memoHit.decisions + ledger.gpuLatest.decisions + ledger.cpuLatest.decisions : 0;
        const geometry = result.named.ddrawTransferCensus as {
            draws: number; presents: number; invalidRanges: number; packetDraws: number;
            worker?: { sent: number; unavailableInputs: number; error: string | null;
                pixels?: { pixels: number; differing: number } | null;
                liveDraws?: number; importedScenes?: number; presentedFrames?: number;
                metrics?: { drawReq: number; skipBadRange: number } };
        } | undefined;
        if (!result.ok || count === 0 || (geometryFrames &&
            (!geometry?.draws || geometry.presents !== geometryFrames || geometry.invalidRanges !== 0 ||
                (copyGeometry && geometry.packetDraws !== geometry.draws) ||
                (worker && (!geometry.worker?.sent || geometry.worker.error ||
                    geometry.worker.metrics?.drawReq !== geometry.worker.sent || geometry.worker.metrics.skipBadRange)) ||
                (comparePixels && (!geometry.worker?.pixels?.pixels || geometry.worker.pixels.differing !== 0)) ||
                (live && (!geometry.worker?.importedScenes || geometry.worker.liveDraws !== geometry.draws)) ||
                (workerPresent && !geometry.worker?.presentedFrames)))) {
            noCoverage.push(bundle);
        }
        decisions += count;
        disagreements += ledger?.disagree ?? 0;
        console.log(JSON.stringify({ bundle, decisions: count, ledger, geometry, readback: result.named.readbackStats,
            screen: result.named.state, guestExitCode: result.guestExited?.exitCode, error: result.error }));
    }
} finally {
    closeHarnessConnection();
}
console.log(JSON.stringify({ bundles: bundles.length, decisions, disagreements, noCoverage }));
if (disagreements || noCoverage.length) process.exitCode = 1;
