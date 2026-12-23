/**
 * Byte-exact check of the DirectDraw Lock readback on whatever DDraw/D3D title is loaded.
 * Self-judging: every case's landed guest bytes are compared with a reference, and the
 * digest compares two builds (or a change against its base) with one number.
 *
 *   bun tools/harness.ts run tools/harness/diagnostics/ddraw-readback-diff.harness.ts
 *   ONLY=565 …            a subset of the case matrix (substring of the case name)
 *   DIGEST=<hex> …        also fail unless the landed bytes hash to this digest
 *
 * Then the census of the decisions that ask for a readback, so a run on a real title also
 * reports whether the GPU-write ledger agrees with the version authority there.
 */
import { harness } from "../../harness";

const ONLY = process.env["ONLY"] ?? "";
const DIGEST = process.env["DIGEST"];

const step = (r: any, cmd: string): any =>
    r.steps?.filter((s: any) => s.cmd === cmd).pop()?.result;

const r: any = await harness()
    .call("readbackDiff", { ...(ONLY ? { only: ONLY } : {}), ...(DIGEST ? { expectDigest: DIGEST } : {}) })
    .call("ddrawLedgerCensus", {})
    .run();

const diff = step(r, "readbackDiff");
const census = step(r, "ddrawLedgerCensus");
if (!diff) {
    console.error(`[ddraw-readback-diff] FAIL — readbackDiff returned nothing (${JSON.stringify(r.error ?? r.steps?.at(-1))})`);
    process.exitCode = 1;
} else {
    for (const row of diff.rows) {
        if (row.ok) continue;
        console.error(`  FAIL ${row.case}: ${row.mismatchedBytes} bytes differ, first at row ${row.firstMismatch.row} ` +
            `col ${row.firstMismatch.col} (got 0x${row.firstMismatch.got.toString(16)}, want 0x${row.firstMismatch.want.toString(16)})`);
    }
    if (census) {
        console.log(`  ledger    memoHit=${census.memoHit.decisions}/${census.memoHit.disagree} ` +
            `gpuLatest=${census.gpuLatest.decisions}/${census.gpuLatest.disagree} ` +
            `cpuLatest=${census.cpuLatest.decisions}/${census.cpuLatest.disagree} (decisions/disagreements)`);
    }
    if (DIGEST && !diff.digestMatches) console.error(`  FAIL digest ${diff.digest}, expected ${DIGEST}`);
    if (diff.pass) {
        console.log(`OK — ${diff.cases} readback cases byte-exact, digest ${diff.digest}`);
    } else {
        console.error(`[ddraw-readback-diff] FAIL — ${diff.failed} of ${diff.cases} cases, digest ${diff.digest}`);
        process.exitCode = 1;
    }
}
