/**
 * Compare the Morrowind main menu after its Bink intros and data loading.
 * Pass the local Morrowind bundle through WGB. The repeated split arm detects
 * input or scene drift independently of the split-versus-ordinary comparison.
 */
import { closeHarnessConnection, harness } from "../../harness";

const bundle = process.env.WGB;
if (!bundle) throw new Error("Set WGB to the local Morrowind bundle");

interface Replay {
    frames: { sha256: string; presenter: string }[];
    replayed: number;
    differences: number[] | null;
}

const recording = {
    startSerial: 0,
    events: [{ atFrame: 2, cmd: "move", args: [120, 120] }],
};

let initialMode: boolean | undefined;
let reference: Replay["frames"] | undefined;
try {
    const initial = await harness().call("d3d8Split").run();
    if (!initial.ok) throw new Error(JSON.stringify(initial.error));
    initialMode = (initial.named.d3d8Split as { wanted: boolean }).wanted;
    for (const [label, split] of [["split", true], ["split repeat", true], ["ordinary", false]] as const) {
        const result = await harness().call("setWorkerFlag", "__d3d8Split", split)
            .openWgb(bundle)
            .tickFrames(120).key("Escape")
            .tickFrames(100).key("Escape")
            .tickFrames(100).key("Escape")
            .tickFrames(620).tickFrames(620, { park: true })
            .replayFrames(recording, [1, 4, 10], reference)
            .pause()
            .state(["video"])
            .call("d3d8Split", { audit: true })
            .run();
        if (!result.ok) throw new Error(`${label}: ${JSON.stringify(result.error)}`);

        const replay = result.named.replayFrames as Replay;
        const state = result.named.state as { video: { plane: { onScreen: boolean } } };
        const mode = result.named.d3d8Split as {
            wanted: boolean;
            stream?: { attached: boolean };
            audit?: { checked: number; differences: string[] };
        };
        if (state.video.plane.onScreen || replay.replayed !== 1 ||
            replay.frames.some(frame => frame.presenter !== "d3d8") ||
            replay.frames[0]?.sha256 === replay.frames[1]?.sha256) {
            throw new Error(`${label}: expected D3D8 menu pixels to change after one replayed input, with no video overlay`);
        }
        if (mode.wanted !== split || (split && (!mode.stream?.attached ||
            !mode.audit?.checked || mode.audit.differences.length !== 0))) {
            throw new Error(`${label}: D3D8 split mode or the twin audit failed`);
        }
        if (replay.differences?.length) {
            throw new Error(`${label}: mismatched frames at offsets ${replay.differences.join(", ")}`);
        }
        reference ??= replay.frames;
        console.log(`${label}: ${replay.frames.length} frames, ${mode.audit?.checked ?? 0} twin states checked`);
    }
} finally {
    try {
        if (initialMode !== undefined) {
            await harness().call("setWorkerFlag", "__d3d8Split", initialMode).run();
        }
    } finally {
        closeHarnessConnection();
    }
}
