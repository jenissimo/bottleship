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

/** A second processor also costs a worker, memory and some certainty, so it has to gain at least this much. */
const WORTH_IT = 0.05;

/** `sameScene`: all runs showed the same picture. */
export function processorVerdict(runs: readonly ProcessorRun[], sameScene: boolean): { worthIt: boolean; text: string } {
    const no = (text: string) => ({ worthIt: false, text });
    const of = (count: 1 | 2) => runs.filter(run => run.processors === count);
    const failure = (count: 1 | 2) => {
        const run = of(count).find(({ failed, frameMs }) => failed !== undefined || frameMs === null);
        return run && (run.failed ?? "it showed no frames");
    };
    const one = failure(1), two = failure(2);
    if (one) return no(`No answer: the game failed with one processor too (${one}).`);
    if (two) return no(`Keep the default: with two processors the game failed (${two}).`);
    if (of(1).length === 0 || of(2).length === 0) return no("No answer: both settings have to be measured.");
    if (of(2).some(run => run.second === "off")) return no("No answer: the guest had one processor only. A second one needs the Fast compatibility mode.");
    if (!sameScene) return no("No answer: the runs did not show the same scene. Bring the game to a fixed one with --args or --play.");
    const times = (count: 1 | 2) => of(count).map(run => run.frameMs!);
    const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
    const before = times(1), after = times(2);
    const numbers = `${mean(before).toFixed(1)} -> ${mean(after).toFixed(1)} ms per frame`;
    if (of(2).every(run => run.second === "unused")) return no(`Keep the default: the game has no second busy thread in this scene (${numbers}).`);
    if (Math.max(...after) >= Math.min(...before)) return no(`Keep the default: the gain is not larger than the spread of the runs (${numbers}).`);
    if (1 - mean(after) / mean(before) < WORTH_IT) return no(`Keep the default: two processors gain too little (${numbers}).`);
    return { worthIt: true, text: `Two processors are faster (${numbers}). Play the game with them for a while before you set it.` };
}
