export type PeAotSource = "cache" | "compiler";

export interface PeAotWork {
    stage: "discover" | "lift" | "optimize" | "inline" | "emit";
    completed: number;
    total?: number;
}

// By the compiler's phase numbers.
const COMPILER_PHASES = ["discover", "lift", "optimize", "emit", "inline"] as const;
const UPDATE_INTERVAL_MS = 125;

/** Turns the compiler's progress callback into page updates: every stage change, and a few per second within a stage. */
export function createPeAotWorkReporter(post: (work: PeAotWork) => void, now: () => number = () => performance.now()) {
    let pending: PeAotWork | undefined;
    let lastStage: PeAotWork["stage"] | undefined;
    let lastUpdate = -Infinity;
    const flush = () => {
        if (!pending) return;
        post(pending);
        lastUpdate = now();
        pending = undefined;
    };
    const update = (phase: number, completed: number, total: number) => {
        const compilerPhase = COMPILER_PHASES[phase];
        if (!compilerPhase) return;
        // The last optimized function starts the inlining pass, whose first report comes later (never, from older compilers).
        const inlining = compilerPhase === "optimize" && total > 0 && completed >= total;
        const stage = inlining ? "inline" : compilerPhase;
        const changed = stage !== lastStage;
        if (changed) flush();
        pending = { stage, completed, total: inlining ? undefined : total || undefined };
        lastStage = stage;
        if (changed || now() - lastUpdate >= UPDATE_INTERVAL_MS) flush();
    };
    return { update, flush };
}

export type PeAotStatus =
    | { phase: "lookup" | "starting" | "output" }
    | { phase: "compiling"; startedAt: number; work?: PeAotWork }
    | { phase: "finalizing" | "ready"; source: PeAotSource }
    | { phase: "fallback"; reason: "timeout"; budgetMs: number }
    | { phase: "fallback"; reason: "ineligible" | "image-changed" | "error" | "skipped" };

export type PeAotProgress = PeAotStatus & {
    type: "pe_aot_progress";
    launchId: number;
    attempt: number;
    module: string;
    canSkip?: boolean;
};
