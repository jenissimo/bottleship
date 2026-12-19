import { useEffect, useState } from "react";
import type { StatsOverlay } from "../worker/core/stats-overlay";
import type { WwtMode } from "../worker/wwt/mode";
import s from "./PerformanceHud.module.css";

type Sample = NonNullable<ReturnType<StatsOverlay["hostSnapshot"]>>;
const rounded = (value: number | null | undefined) => value == null ? "—" : value.toFixed(value < 10 ? 1 : 0);

export function PerformanceHud({ worker, mode }: { worker: Worker; mode: WwtMode }) {
  // Subscribe here, not in App: a sample should never re-render the game shell.
  const [sample, setSample] = useState<Sample>();
  useEffect(() => {
    const receive = ({ data }: MessageEvent) => {
      if (data?.type === "wwt_stats") setSample(data);
      if (data?.type === "child_session" || data?.type === "child_session_reset" || data?.type === "cpu_backend_ready") setSample(undefined);
    };
    worker.addEventListener("message", receive);
    return () => worker.removeEventListener("message", receive);
  }, [worker]);

  const { health, frames, stats, capacity } = sample ?? {};
  const busy = health?.busyShare;
  const scale = stats?.maxMs || 1;
  return (
    <aside className={s.panel} aria-label="Game performance">
      <div className={s.head}>
        <strong>{rounded(health?.presentsPerSec)} <span>FPS</span></strong>
        <span>WWT {mode}</span>
      </div>
      <div className={s.row}>
        {mode === "fast" ? (
          <span>Worker <b>{busy == null ? "—" : Math.round(busy * 100) + "%"}</b></span>
        ) : (
          <span><b>{rounded(health?.mips)}</b> MIPS</span>
        )}
        <span>Avg <b>{rounded(stats?.meanMs)}</b> ms</span>
      </div>
      {!!frames?.length && stats && capacity && (
        <>
          <svg className={s.graph} viewBox={`0 0 ${capacity} 32`} preserveAspectRatio="none" aria-hidden>
            <path d={frames.map((t, i) => `M${capacity - frames.length + i + .5} 32V${(32 - 32 * t / scale).toFixed(2)}`).join("")} />
          </svg>
          <div className={s.row}>
            <span>P99 <b>{rounded(stats.p99Ms)}</b> ms</span>
            <span>Max <b>{rounded(stats.maxMs)}</b> ms</span>
          </div>
        </>
      )}
    </aside>
  );
}
