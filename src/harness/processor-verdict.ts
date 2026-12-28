/** What `harness processors` measured in one run of a game, and what that says about the bundle's setting. */
export interface ProcessorRun {
    processors: 1 | 2;
    /** Mean frame time, null if the game showed no frames. */
    frameMs: number | null;
    /** What ended the run before it was measured. */
    failed?: string;
    /** With two processors: the guest had both, and the second one ran a thread. */
    second?: "off" | "unused" | "used";
}

/** Smaller differences are not worth a word. */
const NOTABLE = 0.05;

/**
 * `sameScene`: all runs showed the same picture. `usual`: what the game gets on a large host if the
 * bundle asks for nothing. `ask`: what it has to ask for, null if the usual number is right.
 */
export function processorVerdict(runs: readonly ProcessorRun[], sameScene: boolean, usual: 1 | 2 = 2): { ask: 1 | 2 | null; text: string } {
    const no = (text: string) => ({ ask: null, text });
    const of = (count: 1 | 2) => runs.filter(run => run.processors === count);
    const failure = (count: 1 | 2) => {
        const run = of(count).find(({ failed, frameMs }) => failed !== undefined || frameMs === null);
        return run && (run.failed ?? "it showed no frames");
    };
    const one = failure(1), two = failure(2);
    if (one) return no(`No answer: the game failed with one processor too (${one}).`);
    if (two) {
        const failed = `With two processors the game failed (${two}), with one it runs.`;
        if (usual === 1) return no(`${failed} Keep the default: a program of its age gets one.`);
        return { ask: 1, text: `${failed} Report it: a fault of ours gets a fix for every game. Until then the bundle can ask for one.` };
    }
    if (of(1).length === 0 || of(2).length === 0) return no("No answer: both settings have to be measured.");
    if (of(2).some(run => run.second === "off")) return no("No answer: the guest had one processor only. A second one needs the Fast compatibility mode.");
    if (!sameScene) return no("No answer: the runs did not show the same scene. Bring the game to a fixed one with --args or --play.");
    const times = (count: 1 | 2) => of(count).map(run => run.frameMs!);
    const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
    const before = times(1), after = times(2);
    const numbers = `${mean(before).toFixed(1)} -> ${mean(after).toFixed(1)} ms per frame`;
    if (of(2).every(run => run.second === "unused")) return no(`Keep the default: the game has no second busy thread in this scene, so two change nothing (${numbers}).`);
    const change = mean(after) / mean(before) - 1;
    if (Math.max(...after) < Math.min(...before) && change < -NOTABLE) {
        if (usual === 2) return no(`Keep the default: two processors are faster (${numbers}).`);
        return { ask: 2, text: `Two processors are faster (${numbers}), but a program of its age gets one. The bundle can ask for two: play the game for a while with them first.` };
    }
    if (usual === 2 && Math.min(...after) > Math.max(...before) && change > NOTABLE) return no(`Two processors are slower (${numbers}). Report it: the emulator should have kept the threads together.`);
    return no(`Keep the default: two processors are as fast as one here (${numbers}).`);
}
