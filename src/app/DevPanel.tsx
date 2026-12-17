import {
  Camera, ChartLineUp, Cpu, Database, FolderOpen, Gauge,
  HardDrive, ListChecks, Scroll, Sliders, TerminalWindow, VideoCamera,
} from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { keepGameFocus, type Engine } from "./EmulatorBar";
import s from "./DevPanel.module.css";

interface DevPanelProps {
  engine?: Engine;
  onLoadFile: (file: File) => boolean;
  /** Dev-server only (the listing route does not exist in a build) — omitted otherwise. */
  onOpenBundles?: () => void;
  /** Dev-server only: the manual smoke-run checklist. */
  onOpenSmokeRun?: () => void;
  onCaptureFrame: () => void;
  onOpenLogViewer: () => void;
  onOpenProfiler: () => void;
  onOpenMemory: () => void;
  onOpenDebugGpu: () => void;
  onOpenFrameAnalysis: () => void;
  onOpenStorage: () => void;
  onOpenOpfsTool: () => void;
  onOpenRegistryTool: () => void;
  fpuStrictEnabled: boolean;
  onToggleFpuStrict: (strict: boolean) => void;
  loggingEnabled: boolean;
  onToggleLogging: () => void;
}

export default function DevPanel(props: DevPanelProps) {
  const input = useRef<HTMLInputElement>(null);
  const [current, setSelected] = useState("Session");
  const groups = ["Session", "Inspect", "Storage"];

  return (
    <section data-host-keys onMouseDown={keepGameFocus} id="developer-tools" className={s.panel} aria-label="Developer tools">
      <input ref={input} type="file" id="pe-loader" accept=".exe,.dll,.wgb" hidden
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          if (file && props.onLoadFile(file)) event.currentTarget.value = "";
        }}
      />
      <div className={s.groups} role="group" aria-label="Tool groups">
        {groups.map(name => (
          <button key={name} onClick={() => setSelected(name)} aria-pressed={name === current}>{name}</button>
        ))}
      </div>
      <div className={s.commands} role="group" aria-label={current}>
        {current === "Session" && (
          <>
            <button onClick={() => input.current?.click()} title="Open a .wgb, .exe or .dll file"><FolderOpen />Load file</button>
            {props.onOpenBundles && <button onClick={props.onOpenBundles}><HardDrive />Bundles</button>}
            {props.onOpenSmokeRun && <button onClick={props.onOpenSmokeRun}><ListChecks />Smoke run</button>}
            <button onClick={props.onCaptureFrame}><Camera />Capture frame</button>
            {props.engine === "v86" && (
              <button aria-pressed={props.fpuStrictEnabled} onClick={() => props.onToggleFpuStrict(!props.fpuStrictEnabled)}
                title="Use 80-bit x87 precision instead of the relaxed 64-bit path">
                {props.fpuStrictEnabled ? "Strict FPU" : "Relaxed FPU"}
              </button>
            )}
          </>
        )}
        {current === "Inspect" && (
          <>
            <button onClick={props.onOpenLogViewer}><TerminalWindow />Debug logs</button>
            <button onClick={props.onOpenProfiler}><Gauge />Profiler</button>
            <button onClick={props.onOpenMemory}><Cpu />Memory</button>
            <button onClick={props.onOpenDebugGpu}><ChartLineUp />GPU</button>
            <button onClick={props.onOpenFrameAnalysis}><VideoCamera />Frame analysis</button>
            <button onClick={props.onToggleLogging} aria-pressed={props.loggingEnabled}>
              <Scroll />Logging {props.loggingEnabled ? "on" : "off"}
            </button>
          </>
        )}
        {current === "Storage" && (
          <>
            <button onClick={props.onOpenStorage}><Database />Manage storage</button>
            <button onClick={props.onOpenOpfsTool}><HardDrive />OPFS</button>
            <button onClick={props.onOpenRegistryTool}><Sliders />Registry</button>
          </>
        )}
      </div>
    </section>
  );
}
