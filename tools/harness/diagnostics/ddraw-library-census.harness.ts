/**
 * P4 acceptance check for the DDraw/D3D7 library. Set WGB_ROOT to the directory
 * containing the demo bundles. Pass bundle filenames to run a subset or a full
 * local edition. DDRAW_CENSUS_MS sets the observation window per bundle.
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
        const result = await harness().reload()
            .call("setWorkerFlag", "__ddrawLedgerAuthority", true)
            .openWgb(`${root.replace(/[\\/]$/, "")}/${bundle}`, { reload: false })
            .sleep(duration)
            .call("ddrawLedgerCensus").call("readbackStats")
            .state(["screen"]).pause().run();
        const ledger = result.named.ddrawLedgerCensus as Ledger | undefined;
        const count = ledger ? ledger.memoHit.decisions + ledger.gpuLatest.decisions + ledger.cpuLatest.decisions : 0;
        if (!result.ok || count === 0) noCoverage.push(bundle);
        decisions += count;
        disagreements += ledger?.disagree ?? 0;
        console.log(JSON.stringify({ bundle, decisions: count, ledger, readback: result.named.readbackStats,
            screen: result.named.state, guestExitCode: result.guestExited?.exitCode, error: result.error }));
    }
} finally {
    closeHarnessConnection();
}
console.log(JSON.stringify({ bundles: bundles.length, decisions, disagreements, noCoverage }));
if (disagreements || noCoverage.length) process.exitCode = 1;
