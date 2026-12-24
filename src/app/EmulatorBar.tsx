import { ArrowLeft, ArrowsIn, ArrowsOut, ChartLine, FloppyDisk, GearSix, Pause, Play, TerminalWindow } from "@phosphor-icons/react";
import type { MouseEvent, ReactNode } from "react";
import type { WwtMode } from "../worker/wwt/mode";
import s from "./App.module.css";

export type Engine = WwtMode | "v86";
export function engineLabel(engine: Engine) {
  return engine === "v86" ? "v86" : `WWT ${engine}`;
}

// Clicking a control must not strand keyboard input on the host. Tab and
// keyboard activation still focus controls normally.
export function keepGameFocus(event: MouseEvent) {
  if (event.button === 0 && event.target instanceof Element && event.target.closest("button")) {
    event.preventDefault();
  }
}

interface ToolbarProps {
  engine?: Engine;
  title: string;
  subtitle?: string | null;
  paused: boolean;
  canPause: boolean;
  fullscreen: boolean;
  stats: boolean;
  tools: boolean;
  network?: ReactNode;
  canSave: boolean;
  /** Absent while savestates are switched off in the settings. */
  onSaves?: () => void;
  onPause: () => void;
  onFullscreen: () => void;
  onStats: () => void;
  onTools: () => void;
  onSettings: () => void;
}

export function EmulatorToolbar(props: ToolbarProps) {
  const pause = props.paused ? "Resume" : "Pause";
  const fullscreen = props.fullscreen ? "Exit fullscreen" : "Fullscreen";
  const btn = s["emu-topbar-btn"];
  return (
    <header data-host-keys onMouseDown={keepGameFocus} className={s["emu-topbar"]}>
      <a className={btn} href="/" aria-label="Back to library" title="Back to library">
        <ArrowLeft size={17} aria-hidden /><span>Library</span>
      </a>
      <div className={s["emu-game-title"]}>
        <span className={s["emu-game-name"]} title={props.title}>{props.title}</span>
        {props.subtitle && <span className={s["emu-game-subtitle"]}>{props.subtitle}</span>}
      </div>
      <div className={s["emu-topbar-actions"]}>
        {props.network}
        <button className={btn} onClick={props.onPause} disabled={!props.canPause} data-paused={props.paused}
          title={pause} aria-label={pause}>
          {props.paused ? <Play weight="fill" aria-hidden /> : <Pause weight="fill" aria-hidden />}
          <span>{pause}</span>
        </button>
        {props.onSaves && (
          <button className={btn} onClick={props.onSaves} disabled={!props.canSave} title="Save and load" aria-label="Saves">
            <FloppyDisk aria-hidden /><span>Saves</span>
          </button>
        )}
        <button className={btn} onClick={props.onStats} aria-pressed={props.stats} aria-label="Performance overlay"
          title={props.engine === "fast" ? "Guest FPS and worker activity. WWT fast does not count retired instructions for MIPS." : "Guest FPS and busy MIPS"}>
          <ChartLine aria-hidden /><span>FPS</span>
        </button>
        <button className={btn} onClick={props.onSettings} title="Settings" aria-label="Settings">
          <GearSix aria-hidden />
        </button>
        <button className={btn} onClick={props.onTools} title="Developer tools" aria-label="Developer tools"
          aria-expanded={props.tools} aria-controls={props.tools ? "developer-tools" : undefined}>
          <TerminalWindow aria-hidden /><span>Tools</span>
        </button>
        <button className={btn} onClick={props.onFullscreen} title={`${fullscreen} (F11)`} aria-label={fullscreen} aria-keyshortcuts="F11">
          {props.fullscreen ? <ArrowsIn aria-hidden /> : <ArrowsOut aria-hidden />}
        </button>
      </div>
    </header>
  );
}

interface InfoProps {
  status: "Paused" | "Playing" | "Loading" | "Stopped" | "Error" | "Ready";
  engine?: Engine;
  resolution?: { width: number; height: number };
  description?: string | null;
}

export function EmulatorInfo({ status, engine, resolution, description }: InfoProps) {
  return (
    <footer className={s["emu-info-strip"]}>
      <span className={s["emu-status"]} data-state={status}>{status}</span>
      {engine && <span>{engineLabel(engine)}</span>}
      {resolution && <span>{resolution.width} × {resolution.height}</span>}
      <span className={s["emu-info-desc"]} title={description ?? undefined}>{description}</span>
      <span className={s["emu-info-hints"]}><kbd>F11</kbd> Fullscreen</span>
    </footer>
  );
}
