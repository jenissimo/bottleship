import { Check, Play, Sailboat } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { launchPhase, launchPercent, launchStages, workPercent, type LaunchProgress } from "./launch-progress";
import { canSkipPeAot, peAotStageLabel } from "./pe-aot-loading";
import type { PeAotProgress } from "../worker/wwt/pe-aot-progress";
import s from "./LaunchOverlay.module.css";

function elapsedSeconds(startedAt: number) {
  return Math.max(0, Math.floor((performance.timeOrigin + performance.now() - startedAt) / 1000));
}

function TranslationElapsed({ startedAt }: { startedAt: number }) {
  const [seconds, setSeconds] = useState(() => elapsedSeconds(startedAt));

  useEffect(() => {
    const update = () => setSeconds(elapsedSeconds(startedAt));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  return <span aria-hidden="true" className={s.elapsed}>{seconds}s elapsed</span>;
}


function Meter({ label, percent, module }: { label: string; percent?: number; module?: string }) {
  return (
    <>
      <div className={s.row}>
        <strong role="status">{label}</strong>
        {percent !== undefined && <span className={s.percent} aria-hidden>{Math.floor(percent)}%</span>}
      </div>
      <div className={s.track} role="progressbar" aria-label={module ? `${module} · ${label}` : label} aria-valuenow={percent}>
        <div className={s.fill} style={percent === undefined ? undefined : { width: `${percent}%` }} />
      </div>
    </>
  );
}

function ActiveModule({ event }: { event: PeAotProgress }) {
  const work = event.phase === "compiling" ? event.work : undefined;
  const percent = work && workPercent(work);
  return (
    <div className={s.task}>
      <div className={s.module}><span>WWT AOT</span> {event.module}</div>
      <Meter label={peAotStageLabel(event)} percent={percent} module={event.module} />
      {event.phase === "compiling" && (
        <div className={s.detail}>
          {work && (
            <span>
              {work.completed.toLocaleString()}
              {percent !== undefined && work.total !== undefined && ` / ${work.total.toLocaleString()}`}
              {work.stage === "discover" ? " instructions" : " functions"}
            </span>
          )}
          <TranslationElapsed startedAt={event.startedAt} />
        </div>
      )}
    </div>
  );
}

function Results({ results }: { results: PeAotProgress[] }) {
  const latest = results.at(-1);
  if (!latest) return null;
  return (
    <div className={s.results}>
      <div role="status">{peAotStageLabel(latest)} <span>· {latest.module}</span></div>
      {results.length > 1 && (
        <details>
          <summary>Earlier modules ({results.length - 1})</summary>
          <ul>
            {results.slice(0, -1).reverse().map(event => (
              <li key={event.attempt}>{event.module} · {peAotStageLabel(event)}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

interface LaunchOverlayProps {
  title: string;
  cover?: string | null;
  progress: LaunchProgress;
  /** What the player should know about this start: it can explain why the game never shows a picture. */
  notes: string[];
  onSkipAot: () => void;
}

export function LaunchOverlay({ title, cover, progress, notes, onSkipAot }: LaunchOverlayProps) {
  const [failedCover, setFailedCover] = useState<string>();
  const art = cover && cover !== failedCover ? cover : undefined;
  const phase = launchPhase(progress.phase);
  const aot = progress.peAot;
  const stage = aot?.pending.length ? 2 : phase.stage;

  return (
    <section data-host-keys className={s.overlay} aria-label={`Loading ${title}`} data-fading={progress.fadingOut}>
      {art && <img className={s.backdrop} src={art} alt="" />}
      <div className={s.scroll}>
        <div className={s.content}>
          {art ? (
            <img className={s.cover} src={art} alt="" onError={() => setFailedCover(art)} />
          ) : (
            <div className={s.compass} aria-hidden><Sailboat weight="duotone" /></div>
          )}
          <div className={s.info}>
            <h2>{title}</h2>
            <ol className={s.stages} aria-label="Launch progress">
              {launchStages.map((label, index) => (
                <li key={label} aria-current={index === stage ? "step" : undefined} data-done={index < stage}>
                  <span aria-hidden>{index < stage && <Check weight="bold" />}</span>
                  {label}
                </li>
              ))}
            </ol>
            {aot?.pending.length ? (
              <section className={s.active} aria-label="AOT compilation">
                {aot.pending.map(event => <ActiveModule key={event.attempt} event={event} />)}
              </section>
            ) : (
              <div className={s.task}>
                <Meter label={phase.label} percent={launchPercent(progress)} />
                {progress.label && <div className={s.detail}>{progress.label}</div>}
              </div>
            )}
            {!progress.fadingOut && aot?.pending.some(canSkipPeAot) && (
              <div className={s.skip}>
                <p id="aot-explanation">
                  Ahead-of-time compilation prepares game code before launch and can reduce stutter during play.
                  {" "}If you start now, compilation may continue in the background.
                </p>
                <button type="button" className={s.start} onClick={onSkipAot} aria-describedby="aot-explanation">
                  <Play weight="fill" aria-hidden /> Start now
                </button>
              </div>
            )}
            {aot && <Results results={aot.results} />}
            {notes.map(note => <p key={note} className={s.note} role="status">{note}</p>)}
          </div>
        </div>
      </div>
    </section>
  );
}
