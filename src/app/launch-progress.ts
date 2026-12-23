import type { PeAotLoadingStatus } from "./pe-aot-loading";
import type { PeAotWork } from "../worker/wwt/pe-aot-progress";

export interface LaunchProgress {
  phase: string;
  percent?: number;
  label?: string;
  indeterminate?: boolean;
  fadingOut?: boolean;
  peAot?: PeAotLoadingStatus;
}

export const launchStages = ["Engine", "Game files", "Launch"];

export function launchPhase(phase: string) {
  switch (phase) {
    case "init": return { stage: 0, label: "Starting emulator" };
    case "downloading": return { stage: 1, label: "Downloading game", measured: true };
    case "caching": return { stage: 1, label: "Saving to disk", measured: true };
    case "installing": return { stage: 1, label: "Installing game", measured: true };
    case "packing": return { stage: 1, label: "Packing game files", measured: true };
    case "prefetch": return { stage: 1, label: "Preloading assets", measured: true };
    case "loading": return { stage: 1, label: "Preparing game files" };
    case "starting": case "booting": return { stage: 2, label: "Starting game" };
    default: return { stage: 1, label: "Loading" };
  }
}

// A percentage always belongs to one stage. Some worker messages use a
// placeholder 0 or 100 for phases without a known amount of work.
export function launchPercent(progress: LaunchProgress) {
  const { phase, percent, indeterminate } = progress;
  if (indeterminate || !launchPhase(phase).measured || percent === undefined || !Number.isFinite(percent)) return;
  return Math.max(0, Math.min(100, percent));
}

export function workPercent({ completed, total }: PeAotWork) {
  if (!total || total < 0 || !Number.isFinite(total) || !Number.isFinite(completed)) return;
  return Math.max(0, Math.min(100, Math.floor(100 * completed / total)));
}
