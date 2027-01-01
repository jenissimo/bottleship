import { WinHelp } from "./WinHelp";
import type { HelpTopic } from "../worker/modules/user32/winhelp";
import { ArrowRight } from "@phosphor-icons/react";
import { EmulatorInfo, EmulatorToolbar, type Engine } from "./EmulatorBar";
import { PerformanceHud } from "./PerformanceHud";
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { SessionWorker } from './session-worker';
import { LaunchOverlay } from "./LaunchOverlay";
import { FileDialog, type FileDialogRequest } from "./FileDialog";
import { updatePeAotLoadingStatus } from "./pe-aot-loading";
import type { LaunchProgress } from "./launch-progress";
import type { PeAotProgress } from "../worker/wwt/pe-aot-progress";
import { AudioPauseSync } from "../audio/pause-sync";
import { ChildSessionSurface } from './child-session-surface';
import { gameTakesKeyDefault, hardwareKeyText, hardwareKeyVk } from "./hardware-key-vk";
import { cx } from "../ui/cx";
import s from "./App.module.css";
import OpfsTool from '../debug/OpfsTool';
import WgbBrowser from '../debug/WgbBrowser';
import StorageManagerModal from '../storage/StorageManagerModal';
import RegistryTool from '../debug/RegistryTool';
import DebugLogViewer from '../debug/DebugLogViewer';
import MemoryPanel from '../debug/MemoryPanel';
import ProfilerPanel from '../debug/ProfilerPanel';
import DebugGPUPanel from '../debug/DebugGPUPanel';
import FrameAnalysisPanel from '../debug/FrameAnalysisPanel';
// Dev-only smoke-run checklist. Behind import.meta.env.DEV so a production build drops
// the chunk entirely (the list needs the dev-only /__wgb/list route anyway).
const SmokeRunModal = import.meta.env.DEV ? lazy(() => import('../debug/smoke/SmokeRunModal')) : null;
const SmokePanel = import.meta.env.DEV
  ? lazy(() => import('../debug/smoke/SmokePanel').then((m) => ({ default: m.SmokePanel })))
  : null;
/** Keys typed into a host overlay that takes text (smoke-run note) belong to it, not to
 *  the guest. Opt-in by `data-host-keys` so every other overlay keeps today's routing. */
function isHostKeyTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-host-keys]") !== null;
}
import { InputStatusOverlay, type InputStatus } from './InputStatusOverlay';
import { AudioEngine, AudioPlayEncodedPayload, AudioPlayPayload, AudioUpdatePayload } from "../audio/audio-engine";
import { SOUND_LEDGER_KEY } from "../audio/sound-ledger";
import { getLogClient, sendLogToServer, writeDebugFile, writeDebugFileBase64, rotateLogFile, logArtifactPath } from "../utils/log-client";
import { bundleLogName } from "../utils/bundle-url";
import { sessionFromLocation } from "../harness/session";
import { isAppleMobile } from "../utils/apple-mobile";
import { resolveHostJitPolicy } from "../utils/host-jit-policy";
import { installHarnessFacade } from "../harness/facade";
import { getCachedGamepadMeta, initGamepadCache, readLiveGamepad, rescanGamepads } from "../gamepad-cache";
import GameSelectScreen, { type GameEntry } from "../library/GameSelectScreen";
import SettingsDrawer from "../settings/SettingsDrawer";
import {
  loadNetworkConfig, networkInviteUrl, networkConfigForStorage, NETWORK_SETTINGS_KEY, DEFAULT_LAN_SERVER, networkSuggestion, networkFromLink,
  networkConsentAutoFromLocation, networkConsentStance, rememberedConsentApplies, loadRememberedConsent, saveRememberedConsent,
  normalizeNetworkConfig, generateRoomName, publicLoadUrl,
  type NetworkConfig, type NetworkStatus, type RememberedConsent,
} from "../network-config";
import NetworkPanel, { NetworkIndicator } from "./NetworkPanel";
import { LayerNotes } from "./LayerNotes";
import { NetworkHint } from "./NetworkHint";
import type { NetworkReason } from "./network-reason-text";
import { RoomCommsClient } from "./room-comms-client";
import { useHostModal } from "../harness/use-host-modal";
import SavesPanel from "./SavesPanel";
import { explainLoad, markLoadRequested, requestLoad, takeLoadRequested, type SavesRpc } from "./saves";
import DevPanel from "./DevPanel";
import ExitOverlay from "./ExitOverlay";
import MessageBoxModal, { type MessageBoxRequest } from "../debug/MessageBoxModal";
import type { GuestExitInfo } from "../guest-report";
import { detectBrowserSupport, probeWebGPU, type WebGPUProbeResult } from "../browser-support";
import { canPresentWithWebGL2 } from "../webgl2-support";
import WebGPUErrorOverlay from "./WebGPUErrorOverlay";
import WgbWizardModal from "../wizard/WgbWizardModal";
import ManifestEditorModal from "../wizard/ManifestEditorModal";
import LayersModal from "../library/LayersModal";
import { listAddedGames, removeAddedGame, saveLayerChoice, type AddedGame } from "../wgb-library";
import { ensurePersistentStorageRequested } from "../storage-manager";
import { forgetDownload } from "../worker/runtime/filesystem/wgb-cache-identity";
import { loadGamesCatalog } from "../games-catalog";
import { browserPolicyBlock, loadDeploymentConfig } from "../deployment-config";
import { DEFAULT_QUALITY, mergeQuality, parseStoredQuality, serializeStoredQuality } from "../worker/core/quality-config";
import type { QualityConfig } from "../worker/core/quality-config";
import type { InternalScaleSupport } from "../worker/backends/webgpu/shared/internal-resolution";
import {
  clientToGuestPoint,
  contentRectFromPresentRect,
  type HostRect,
  type PublishedPresentRect,
} from "../worker/backends/webgpu/shared/present-geometry";
import {
  DEFAULT_UI_SETTINGS,
  UI_SETTINGS_STORAGE_KEY,
  fullscreenAspectSize,
  loadUiSettings,
} from "../ui-settings";
import type {
  PresentMode,
  UiSettings,
} from "../ui-settings";
import { INPUT_BUFFER_SIZE, INPUT_INDEX } from "../input/sab-layout";
import { GuestCursorRenderer } from "./guest-cursor";
import { inputDevice } from "../input/virtual-device";
import { relativeIntent } from "../input/relative-intent";
import { HostPointerTrack, wheelPointerTarget, type PointerSpace } from "../input/host-pointer-track";
import { touchDriver } from "../input/touch/driver";
import { TouchControlLayer, type TouchControlsHandle } from "./TouchControlLayer";
import { TouchHud } from "./TouchHud";
import { VirtualKeyboardSheet } from "./VirtualKeyboardSheet";
import { useActiveLayout, type ManifestTouch } from "../input/controls/use-active-layout";
import {
  detectCoarsePrimary, shouldShowTouchHud, shouldShowTouchUi, type PointerKind,
} from "../input/touch-ui-visibility";
import {
  getPointerKind, installPointerKindWatcher, kindOfPointerType, notePointerKind,
  subscribePointerKind,
} from "../input/pointer-kind";
import { setHapticsEnabled } from "../input/haptics";
import { TouchFirstRunHint } from "./TouchFirstRunHint";
import { SlowExecutionHint, type PerfHint } from "./SlowExecutionHint";
import type { HostAction } from "../input/bindings";

async function writeOpfsFile(dir: FileSystemDirectoryHandle, name: string, blob: Blob): Promise<void> {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(blob);
  await writable.close();
}

/**
 * Stage dropped/picked bundle(s) or installer parts into OPFS, then open the bare
 * workspace to launch them — the bridge a File can't otherwise survive a `location.assign`.
 *
 * - single .wgb → staged into wgb-cache/<name>, launched via ?load=<url>. The worker's
 *   load_bundle{url} path checks WgbCache.openSyncSourceForUrl (keyed by filename) before
 *   any fetch, so it reads our staged copy straight off disk (no RAM copy).
 * - installer(s) (single-file GOG .exe, or setup.exe + setup-*.bin slices) → staged into a
 *   fresh _ingest/ dir, launched via ?ingest=1. The dev handler reads them back and feeds
 *   the worker's load_bundle blob/blobs sniff path (PE → inno unpack → wgb).
 */
async function stageFilesAndLaunch(files: File[]): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const bottleship = await root.getDirectoryHandle("bottleship", { create: true });

  if (files.length === 1 && files[0]!.name.toLowerCase().endsWith(".wgb")) {
    const f = files[0]!;
    const cacheDir = await bottleship.getDirectoryHandle("wgb-cache", { create: true });
    await forgetDownload(cacheDir, f.name);
    await writeOpfsFile(cacheDir, f.name, f);
    window.location.assign(`?game=dev&load=${encodeURIComponent(`/apps/byo/${f.name}`)}`);
    return;
  }

  try { await bottleship.removeEntry("_ingest", { recursive: true }); } catch { /* none yet */ }
  const ingestDir = await bottleship.getDirectoryHandle("_ingest", { create: true });
  for (const f of files) await writeOpfsFile(ingestDir, f.name, f);
  window.location.assign(`?game=dev&ingest=1`);
}

type WorkerStatus = "idle" | "ready" | "error";

// CrashFault + formatGuestReport (the crash/exit report machinery) live in
// ./guest-report.ts; the overlay that renders them is ./ExitOverlay.tsx.

type InputSample = {
  t: number;
  mouseX: number;
  mouseY: number;
  buttons: number;
  keyCode: number;
  keyState: number;
  gamepadConnected: number;
  gamepadButtons: number;
  gamepadAxis0: number;
  gamepadAxis1: number;
  gamepadAxis2: number;
  gamepadAxis3: number;
  mouseWheel: number;
  /** DirectInput device deltas contributed by this event. Absent in older recordings;
   *  without them a relative-mouse title (pointer-locked, absolute slots frozen)
   *  replays as a session where nothing moved. */
  dinputDX?: number;
  dinputDY?: number;
};

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    const part = bytes.subarray(i, Math.min(i + chunk, bytes.length));
    binary += String.fromCharCode(...part);
  }
  return btoa(binary);
}

// Graphics "Video / Quality" prefs. Stored separately from UiSettings under its own key
// so it can be loaded/validated through the worker's mergeQuality() (single source of truth
// for ranges/snapping). Treated as a GLOBAL user pref: posted on change + re-sent after each
// game load (the worker re-applies per-game quality from the manifest on top of this).
const QUALITY_STORAGE_KEY = "bottleship.quality";

function loadQuality(): QualityConfig {
  if (typeof window === "undefined") return { ...DEFAULT_QUALITY };
  try {
    return parseStoredQuality(localStorage.getItem(QUALITY_STORAGE_KEY));
  } catch {
    // ignore localStorage errors in restricted contexts
    return { ...DEFAULT_QUALITY };
  }
}

// BrowserSupportInfo + detectBrowserName/detectBrowserSupport (the capability
// gate) live in ./browser-support.ts.

// Persistent state outside the component scope to survive re-mounts
/** sessionStorage key holding a pending self re-exec across the page reload it triggers. */
const REEXEC_KEY = "bs_pending_reexec";
/** sessionStorage key holding a bundle the dev browser asked us to open after a reload.
 *  Separate from REEXEC_KEY on purpose: that one also replaces the manifest's boot args,
 *  and an empty args string is not the same as "boot this bundle normally". */
const PENDING_BUNDLE_KEY = "bs_pending_bundle";
/** Chrome refuses requestPointerLock for ~1.25 s after a user-initiated exit; retries
 *  inside that window are silently rejected, so gate them rather than burn the gesture. */
const POINTER_LOCK_EXIT_COOLDOWN_MS = 1300;
/**
 * How long a guest-driven "stop wanting relative mouse" has to hold before it actually
 * releases Pointer Lock (see pointerLockReleaseTimerRef). Generous on purpose: the
 * guest's own pointer renders from the same tracked absolute position whether or not
 * the lock is held (guest-cursor.ts), so waiting here is invisible to the player — it
 * only delays the real API round trip (and its banner) for a drop that turns out to be
 * a momentary graze, not a committed interaction.
 */
const POINTER_LOCK_RELEASE_SUSTAIN_MS = 500;
/** Bundle a pending re-exec must re-open once window.loadApp exists (dev/harness boots). */
let reExecBundle: { url: string; layers?: string[] } | null = null;
/** `&layers=ru,coop`: the content layers to use instead of the default ones, none when it is empty. */
const layersFromLocation = () => new URLSearchParams(window.location.search).get("layers")?.split(",").filter(Boolean);

/** The layers of a bundle that keep it from starting, and the choice without them. */
interface RefusedLayers { key: string; titles: string[]; rest: string[] }

/** Starts the game again without them. The choice is stored as on the game's card, unless the address has it or the game has no card. */
async function startWithout({ key, rest }: RefusedLayers): Promise<void> {
  const url = new URL(window.location.href), { searchParams } = url;
  if (searchParams.has("load") && !searchParams.has("layers")) await saveLayerChoice(key, rest);
  else searchParams.set("layers", rest.join(","));
  // Going to an address with a `#` part (a network invitation) would only scroll the page.
  window.history.replaceState(null, "", url);
  window.location.reload();
}

let globalWorker: Worker | null = null;
let globalSab: SharedArrayBuffer | null = null;
let globalInputView: Int32Array | null = null;
const savesRpc: SavesRpc = (cmd, args, opts) => (window as any).__BS__.harness.rpc(cmd, args, opts);
let globalOffscreen: OffscreenCanvas | null = null;
let capturePending: { resolve: (blob: Blob) => void; reject: (err: Error) => void } | null = null;
let statsPending: { resolve: (stats: Record<string, number>) => void; reject: (err: Error) => void } | null = null;
let verboseLogPending: { resolve: (text: string) => void; reject: (err: Error) => void } | null = null;
let audioEngine: AudioEngine | null = null;
/** Single writer of the engine's pause state: the UI button and the worker's guest_pause_state both go through it. */
let audioPauseSync: AudioPauseSync | null = null;
let isRecording = false;
let recordStart = 0;
let recordedInputs: InputSample[] = [];

/** Capture the published record for playRecording(). No-op unless recording.
 *  dinputDX/DY are the deltas this event ADDED to the accumulators, not their running
 *  total — the slots are monotonic counters the worker never drains. */
function recordSample(
    inputView: Int32Array, keyCode = 0, keyState = 0, dinputDX = 0, dinputDY = 0,
): void {
    if (!isRecording) return;
    recordedInputs.push({
        t: performance.now() - recordStart,
        dinputDX,
        dinputDY,
        mouseX: inputView[INPUT_INDEX.mouseX],
        mouseY: inputView[INPUT_INDEX.mouseY],
        buttons: inputView[INPUT_INDEX.buttons],
        keyCode,
        keyState,
        gamepadConnected: inputView[INPUT_INDEX.gamepadConnected],
        gamepadButtons: inputView[INPUT_INDEX.gamepadButtons],
        gamepadAxis0: inputView[INPUT_INDEX.gamepadAxis0],
        gamepadAxis1: inputView[INPUT_INDEX.gamepadAxis1],
        gamepadAxis2: inputView[INPUT_INDEX.gamepadAxis2],
        gamepadAxis3: inputView[INPUT_INDEX.gamepadAxis3],
        mouseWheel: inputView[INPUT_INDEX.mouseWheel] ?? 0,
    });
}

// Win32 MessageBox button tables + the dev-mode modal live in ./MessageBoxModal.tsx.

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const [inputStatus, setInputStatus] = useState<InputStatus>({
    padConnected: false,
    padLabel: null,
    guestActive: false,
  });
  const canvasRectRef = useRef<DOMRect | null>(null);
  /** canvasRectRef narrowed to the presented picture (see toContentRect). The ONE rect every
   *  host<->guest mapping uses; canvasRectRef stays the element's own box. */
  const contentRectRef = useRef<HostRect | null>(null);
  // The cursor element is positioned inside the panel, so its transforms are relative
  // to this rect; cached alongside the canvas rect and invalidated by the same events.
  const panelRectRef = useRef<DOMRect | null>(null);
  const cursorCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const isCanvasHoveredRef = useRef(false);
  /** Hit-tested against the canvas rect — the one input to whether we draw the pointer. */
  const isPointerOverCanvasRef = useRef(false);
  /** Sprite position of a SOFTWARE D3D device cursor; null = draw at the pointer. */
  const deviceCursorPosRef = useRef<{ x: number; y: number } | null>(null);
  const [gamesCatalog, setGamesCatalog] = useState<GameEntry[] | null>(null);
  useEffect(() => {
    loadGamesCatalog().then(setGamesCatalog);
  }, []);
  const [workerStatus, setWorkerStatus] = useState<WorkerStatus>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Set when the guest process exits (ExitProcess / crash → SEH → ExitProcess).
  // Dedicated state (not folded into workerStatus) so the "game exited" overlay
  // is driven by one signal and a fresh load clears it. `crashed` distinguishes a
  // clean exit from an unhandled access violation (fault carries EIP/addr).
  const [exitInfo, setExitInfo] = useState<GuestExitInfo | null>(null);
  // A load that DIED still has progress messages in flight behind the exit — a PE link
  // failure reports the crash and the loader then posts its trailing "done". Read
  // synchronously in the message handler (state lags a tick), so the dead load cannot
  // raise the boot overlay back over the crash dialog.
  // Mirrored in an effect, never during render: a render pass can be started, thrown away
  // and replayed (StrictMode, a concurrent update), and a replay carrying the pre-crash
  // snapshot would write `null` back over a ref the message handler has already set.
  const exitInfoRef = useRef<GuestExitInfo | null>(null);
  useEffect(() => { exitInfoRef.current = exitInfo; }, [exitInfo]);
  const [isBufferInitialized, setIsBufferInitialized] = useState(false);
  const [isLoadingApp, setIsLoadingApp] = useState(false);
  // Unified launch overlay model, covering the WHOLE journey click → first flip:
  //   phase: "init" (worker/v86 boot) → downloading/caching/installing/loading (fetch)
  //          → starting → "booting" (PE loaded, guest running until its first frame).
  // `indeterminate` drives a shimmer bar when there is no measurable percent (boot phases).
  // `fadingOut` triggers the crossfade-out once the guest composites its first frame.
  const [loadingProgress, setLoadingProgress] = useState<LaunchProgress | null>(null);
  /** Display name from the loaded WGB manifest (title || name). Used so ?game=dev&load=…
   *  doesn't keep saying "Dev" / "Starting Dev" once the bundle is known. */
  const [bundleDisplayName, setBundleDisplayName] = useState<string | null>(null);
  const [hasImportedBundle, setHasImportedBundle] = useState(false);
  const userImportPendingRef = useRef(false);
  /** Where the running game came from. Null for a file the player picked: no reload can open that again. */
  const launchedUrlRef = useRef<string | null>(null);
  const [savesOpen, setSavesOpen] = useState(false);
  const [savesNotice, setSavesNotice] = useState<string | null>(null);
  const installerInputRef = useRef<HTMLInputElement>(null);
  const handleDroppedFiles = useCallback((fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0 || !globalWorker) return;
    userImportPendingRef.current = true;
    launchedUrlRef.current = null;
    ensurePersistentStorageRequested();
    canvasRef.current?.focus();
    setIsLoadingApp(true);
    setErrorMessage(null);
    setExitInfo(null); // Fresh load supersedes a prior exit/crash overlay
    exitInfoRef.current = null;
    setBundleDisplayName(null);
    setLoadingProgress({ phase: "loading", percent: 0, label: "" });
    // One file uses the blob sniff path; several files use multi-part install.
    globalWorker.postMessage(
      files.length === 1
        ? { type: "load_bundle", blob: files[0] }
        : { type: "load_bundle", blobs: files },
    );
  }, []);
  const loadingFadeTimerRef = useRef<number | null>(null);
  const [addGameOpen, setAddGameOpen] = useState(false);
  const [addedGames, setAddedGames] = useState<AddedGame[]>([]);
  const [layersOf, setLayersOf] = useState<AddedGame | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [opfsToolOpen, setOpfsToolOpen] = useState(false);
  const [wgbBrowserOpen, setWgbBrowserOpen] = useState(false);
  // `?smoke` opens the smoke-run checklist straight away (library or game screen).
  const [smokeRunOpen, setSmokeRunOpen] = useState(
    () => import.meta.env.DEV && new URLSearchParams(window.location.search).has("smoke"),
  );
  const [storageOpen, setStorageOpen] = useState(false);
  /** Chrome-free presentation where the Fullscreen API does not exist (iPhone Safari). */
  const [immersive, setImmersive] = useState(false);
  const [oskOpen, setOskOpen] = useState(false);
  const [controlsHidden, setControlsHidden] = useState(false);
  /** What last drove the app — decides whether the touch UI belongs on screen.
   *  Seeded from the app-global latch, which the library screen has already been
   *  feeding: by the time a game mounts, the launch tap is in. */
  const [lastPointerKind, setLastPointerKind] = useState<PointerKind | null>(getPointerKind);
  const [coarsePrimary] = useState(detectCoarsePrimary);
  /** Manifest gameId — the per-game key for a saved control layout. */
  const [gameId, setGameId] = useState<string | null>(null);
  const [manifestTouch, setManifestTouch] = useState<ManifestTouch | null>(null);
  const touchControlsRef = useRef<TouchControlsHandle | null>(null);
  /** Guest pixels per CSS pixel — the widget layer scales relative motion by it. */
  const guestPerCss = useCallback(() => {
    const rect = contentRectRef.current;
    const space = guestResolutionKnownRef.current
      ? guestResolutionRef.current
      : resolutionRef.current;
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 1, y: 1 };
    return { x: space.width / rect.width, y: space.height / rect.height };
  }, []);
  const [mainSettingsOpen, setMainSettingsOpen] = useState(false);
  const [registryToolOpen, setRegistryToolOpen] = useState(false);
  const [logViewerOpen, setLogViewerOpen] = useState(false);
  const [memoryPanelOpen, setMemoryPanelOpen] = useState(false);
  const [profilerOpen, setProfilerOpen] = useState(false);
  const [debugGpuOpen, setDebugGpuOpen] = useState(false);
  const [frameAnalysisOpen, setFrameAnalysisOpen] = useState(false);
  const [engine, setEngine] = useState<Engine>();
  const [statsOverlayEnabled, setStatsOverlayEnabled] = useState(false);
  const [perfHint, setPerfHint] = useState<PerfHint | null>(null);
  const dismissPerfHint = useCallback(() => setPerfHint(null), []);
  const [layerNotes, setLayerNotes] = useState<string[]>([]);
  const [layerHint, setLayerHint] = useState(false);
  const dismissLayerHint = useCallback(() => setLayerHint(false), []);
  const [refusedLayers, setRefusedLayers] = useState<RefusedLayers | null>(null);
  const [fpuStrictEnabled, setFpuStrictEnabled] = useState(false);
  const [helpTopics, setHelpTopics] = useState<HelpTopic[] | null>(null);
  const [messageBox, setMessageBox] = useState<MessageBoxRequest | null>(null);
  const [fileDialogs, setFileDialogs] = useState<FileDialogRequest[]>([]);
  const fileDialog = fileDialogs[0] ?? null;

  // Publish a dismisser for the prompt that is on screen. The harness's auto-answer is
  // consulted once, BEFORE render, so a script that wants the prompt as a pause point
  // (stop here, arm logging, continue) has nothing to answer it with afterwards.
  useEffect(() => {
    const harness = (window as any).__BS__?.harness;
    if (!messageBox) return;
    return harness?.addLiveModal?.({
      box: { text: messageBox.text, caption: messageBox.caption },
      dismiss: (result: number) => {
        messageBox.worker.postMessage({ type: "message_box_result", id: messageBox.id, result });
        setMessageBox(null);
      },
    });
  }, [messageBox]);
  /** For each message box that the program draws itself: tells the harness that it is closed. */
  const guestBoxesRef = useRef(new Map<number, () => void>());
  const [isPaused, setIsPaused] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [uiSettings, setUiSettings] = useState<UiSettings>(() => loadUiSettings());
  const [network, setNetwork] = useState<NetworkConfig | null>(() => loadNetworkConfig());
  const networkRef = useRef(network);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatus>({ state: "offline" });
  const [roomComms] = useState(() => new RoomCommsClient(request =>
    globalWorker?.postMessage({ type: "room_comms_send", request })));
  useEffect(() => () => roomComms.reset(), [roomComms]);
  const handleNetworkChange = useCallback((config: NetworkConfig | null) => {
    networkRef.current = config;
    window.history.replaceState(null, "", networkInviteUrl(window.location.href, config));
    setNetwork(config);
    setNetworkStatus({ state: config ? "connecting" : "offline" });
    try { localStorage.setItem(NETWORK_SETTINGS_KEY, JSON.stringify(networkConfigForStorage(config))); } catch { /* Storage may be unavailable. */ }
    globalWorker?.postMessage({ type: "set_network", network: config });
  }, []);
  // Network permission (worker/net/network-consent.ts). Nothing connects until the user
  // picked a room; the answer holds for the running game.
  const networkStatusRef = useRef(networkStatus);
  const [consentRequest, setConsentRequest] = useState<{ reason: NetworkReason } | null>(null);
  const consentRequestOpenRef = useRef(false);
  /** The guests that wait (the game, its launcher, or both): one answer releases them all. */
  const consentWaitersRef = useRef<{ id: number; worker: Worker | MessagePort }[]>([]);
  const [networkPanelOpen, setNetworkPanelOpen] = useState(false);
  const [networkTouched, setNetworkTouched] = useState(() => networkFromLink(window.location.search, window.location.hash));
  const [networkHint, setNetworkHint] = useState(false);
  const networkHintShownRef = useRef(false);
  const dismissNetworkHint = useCallback(() => setNetworkHint(false), []);
  const consentDecisionRef = useRef<"granted" | "denied" | null>(null);
  /** The harness answered "offline" for this tab, whatever game it loads. */
  const consentPresetOfflineRef = useRef(false);
  /** The connection attempt that becomes the answer once the relay is actually up. */
  const consentAnswerRef = useRef<{ source: "user" | "remembered" | "unattended"; reason: NetworkReason; remember: RememberedConsent | null } | null>(null);
  const consentGameKeyRef = useRef<string | null>(null);
  const syncConsentStance = useCallback(() => {
    const { search, hash } = window.location, key = consentGameKeyRef.current;
    globalWorker?.postMessage({ type: "set_network_consent", mode: "ask", stance: networkConsentStance({
      refused: consentPresetOfflineRef.current || consentDecisionRef.current === "denied",
      unattended: networkConsentAutoFromLocation(search),
      link: networkSuggestion(search, hash, null),
      remembered: key ? loadRememberedConsent(key) : null,
      saved: networkRef.current,
    }) });
  }, []);
  const settleConsent = useCallback((granted: boolean) => {
    consentDecisionRef.current = granted ? "granted" : "denied";
    consentAnswerRef.current = null;
    consentRequestOpenRef.current = false;
    for (const waiter of consentWaitersRef.current.splice(0))
      waiter.worker.postMessage({ type: "network_consent_result", id: waiter.id, granted });
    setConsentRequest(null);
    setNetworkHint(false);
    syncConsentStance();
  }, [syncConsentStance]);
  const openConsentRequest = useCallback((reason: NetworkReason) => {
    consentRequestOpenRef.current = true;
    setNetworkPanelOpen(false);
    setConsentRequest({ reason });
  }, []);
  /** Leave the relay without forgetting the saved server and room. */
  const dropNetwork = useCallback(() => {
    roomComms.reset();
    globalWorker?.postMessage({ type: "set_network", network: null });
    setNetworkStatus({ state: "offline" });
  }, [roomComms]);
  const handleSettingsNetworkChange = useCallback((config: NetworkConfig | null) => {
    consentAnswerRef.current = null;
    if (!config && consentDecisionRef.current === "granted") consentDecisionRef.current = "denied";
    handleNetworkChange(config);
    syncConsentStance();
  }, [handleNetworkChange, syncConsentStance]);
  const handleConsentConnect = useCallback((config: NetworkConfig, remember: boolean) => {
    consentPresetOfflineRef.current = false;
    consentAnswerRef.current = { source: "user", reason: {},
      remember: remember ? { choice: "connect", serverUrl: config.serverUrl, room: config.room } : null };
    if (!consentWaitersRef.current.length) consentDecisionRef.current = "granted";
    setNetworkHint(false);
    handleNetworkChange(config);
    syncConsentStance();
  }, [handleNetworkChange, syncConsentStance]);
  const handleConsentNotNow = useCallback((remember: boolean) => {
    if (remember && consentGameKeyRef.current) {
      saveRememberedConsent(consentGameKeyRef.current, { choice: "offline" });
      // A room left in the address bar would outrank that answer after a reload.
      window.history.replaceState(null, "", networkInviteUrl(window.location.href, null));
    }
    if (networkStatusRef.current.state !== "offline") dropNetwork();
    settleConsent(false);
  }, [dropNetwork, settleConsent]);
  const handleConsentRequest = useCallback((id: number, reason: NetworkReason, target: Worker | MessagePort) => {
    setNetworkTouched(true);
    consentWaitersRef.current.push({ id, worker: target });
    if (consentPresetOfflineRef.current || consentDecisionRef.current === "denied") { settleConsent(false); return; }
    if (consentDecisionRef.current === "granted" && networkStatusRef.current.state === "connected") { settleConsent(true); return; }
    // The open dialog, or the connection already on its way, answers this guest too.
    if (consentRequestOpenRef.current || consentAnswerRef.current) return;
    const { search, hash } = window.location, key = consentGameKeyRef.current;
    const unattended = networkConsentAutoFromLocation(search);
    const link = networkSuggestion(search, hash, networkRef.current);
    const entry = !unattended && key ? loadRememberedConsent(key) : null;
    const remembered = rememberedConsentApplies(entry, link) ? entry : null;
    if (remembered?.choice === "offline") { settleConsent(false); return; }
    let config: NetworkConfig | null = null;
    try {
      const invite = link.invite ? { invite: link.invite } : {};
      if (remembered?.choice === "connect") config = normalizeNetworkConfig({ serverUrl: remembered.serverUrl, room: remembered.room, ...(link.room === remembered.room ? invite : {}) });
      else if (unattended) config = networkRef.current ?? normalizeNetworkConfig({ serverUrl: link.serverUrl, room: link.room || generateRoomName(), ...invite });
    } catch { config = null; }
    if (config) {
      consentAnswerRef.current = { source: unattended ? "unattended" : "remembered", reason, remember: null };
      handleNetworkChange(config);
      return;
    }
    if (unattended) { settleConsent(false); return; }
    openConsentRequest(reason);
  }, [settleConsent, openConsentRequest, handleNetworkChange]);
  const handleConsentNotice = useCallback(() => {
    setNetworkTouched(true);
    const key = consentGameKeyRef.current;
    if (networkHintShownRef.current || consentDecisionRef.current || (key && loadRememberedConsent(key))) return;
    networkHintShownRef.current = true;
    setNetworkHint(true);
  }, []);
  const handleFreshLaunch = useCallback(() => {
    consentWaitersRef.current = [];
    consentAnswerRef.current = null;
    consentRequestOpenRef.current = false;
    networkHintShownRef.current = false;
    // A room the player is in stays; an answer to the previous game does not.
    consentDecisionRef.current = networkStatusRef.current.state === "offline" ? null : "granted";
    setConsentRequest(null);
    setNetworkHint(false);
    syncConsentStance();
  }, [syncConsentStance]);
  const handleNetworkState = useCallback((status: NetworkStatus) => {
    networkStatusRef.current = status;
    setNetworkStatus(status);
    if (status.state !== "offline") setNetworkTouched(true);
    const attempt = consentAnswerRef.current;
    if (status.state === "connected") {
      if (attempt?.remember && consentGameKeyRef.current) saveRememberedConsent(consentGameKeyRef.current, attempt.remember);
      settleConsent(true);
    } else if (status.state === "error" || status.state === "disconnected") {
      consentAnswerRef.current = null;
      if (!consentWaitersRef.current.length || consentRequestOpenRef.current) return;
      // Unattended: no one can fix the server, so the guest sees no network instead of a hang.
      if (attempt?.source === "unattended") { dropNetwork(); settleConsent(false); }
      // The remembered room did not answer: the player decides, with the error in the dialog.
      else openConsentRequest(attempt?.reason ?? {});
    }
  }, [settleConsent, openConsentRequest, dropNetwork]);
  const consentHandlersRef = useRef({ handleConsentRequest, handleConsentNotice, handleFreshLaunch, handleNetworkState, syncConsentStance });
  consentHandlersRef.current = { handleConsentRequest, handleConsentNotice, handleFreshLaunch, handleNetworkState, syncConsentStance };
  const [quality, setQuality] = useState<QualityConfig>(() => loadQuality());
  const qualityRef = useRef<QualityConfig>(quality);
  // Quality keys the ACTIVE graphics backend told us (via the set_quality ack) it does
  // not implement — see shared/quality-capabilities.ts. Surfaced in QualityPanel so a
  // knob that provably does nothing on this backend reads as such, not as "applied".
  const [unsupportedQualityKeys, setUnsupportedQualityKeys] = useState<ReadonlySet<string>>(new Set());
  // Whether the active backend applies `internalScale` at all, and what Auto means there —
  // a different question from "is this key currently a gap" (see QualityPanel). Optimistic
  // until the first ack, so a panel opened before any backend registered reads as before.
  const [internalScaleSupport, setInternalScaleSupport] = useState<InternalScaleSupport>({ implemented: true, autoIsNative: false });
  // Keys where the worker's EFFECTIVE config differs from the preference we sent — i.e. the
  // loaded game's manifest is overriding them. Derived from the ack rather than asked for
  // separately: the ack already carries the effective config, and anything else could drift
  // from it. Cleared naturally on the next ack, so unloading a game clears it too.
  const [overriddenQualityKeys, setOverriddenQualityKeys] = useState<ReadonlySet<string>>(new Set());
  const [guestResolution, setGuestResolution] = useState({ width: 1024, height: 768 });
  // Canvas physical-pixel backing size (clientWidth/Height × devicePixelRatio) — mirrors
  // resolutionRef.current as React state so QualityPanel can show what "Internal
  // resolution: Auto" is actually fitting to right now (resolveInternalScaleFactor takes
  // the same two numbers the worker's own render path uses).
  const [canvasRenderSize, setCanvasRenderSize] = useState({ width: 0, height: 0 });
  const [viewportSize, setViewportSize] = useState(() => ({
    width: typeof window !== "undefined" ? Math.max(1, window.innerWidth) : 1,
    height: typeof window !== "undefined" ? Math.max(1, window.innerHeight) : 1,
  }));
  const [loggingEnabled, setLoggingEnabled] = useState(() => {
    const saved = localStorage.getItem('bottleship_logging_enabled');
    return saved !== null ? saved === 'true' : false; // Default: disabled
  });
  const [devPanelOpen, setDevPanelOpen] = useState(() => {
    if (new URLSearchParams(window.location.search).get('game') === 'dev') return true;
    try { return localStorage.getItem('bottleship_dev_panel') === 'true'; } catch { return false; }
  });
  const toggleDevPanel = useCallback(() => {
    setDevPanelOpen(prev => {
      const next = !prev;
      try { localStorage.setItem('bottleship_dev_panel', String(next)); } catch {}
      return next;
    });
  }, []);

  const presentModeRef = useRef<PresentMode>(uiSettings.presentMode);
  const guestResolutionRef = useRef({ x: 0, y: 0, width: 1024, height: 768 });
  // True once the guest has published its own resolution (the "app_resize" handler below).
  // Pointer mapping is ALWAYS in guest-resolution space (SetCursorPos, GetCursorPos, DirectInput
  // absolute axes are all guest-relative) — but guestResolutionRef starts at a 1024x768
  // PLACEHOLDER indistinguishable from a real 1024x768 guest mode, so a boot-time pointer
  // event before the first publish must fall back to the render size instead of trusting it.
  const guestResolutionKnownRef = useRef(false);
  /** The part of the guest screen the canvas shows, in guest screen coordinates — the
   *  space every pointer position is mapped into and clamped against. */
  const pointerSpace = useCallback((): PointerSpace => {
    if (!guestResolutionKnownRef.current) {
      const backing = resolutionRef.current;
      return { x: 0, y: 0, width: Math.max(1, backing.width), height: Math.max(1, backing.height) };
    }
    const view = guestResolutionRef.current;
    return { x: view.x, y: view.y, width: Math.max(1, view.width), height: Math.max(1, view.height) };
  }, []);
  // Current UI settings, readable from non-React callbacks (e.g. the audio-engine
  // creation path, which may run after the settings-apply effect has fired).
  const uiSettingsRef = useRef<UiSettings>(uiSettings);
  /**
   * On a touch device the virtual pad is permanently available — it is simply not
   * drawn yet. Titles of this era enumerate joysticks ONCE at startup, so waiting
   * for the overlay to appear means the game has already taken its "no controller"
   * branch and will never look again. Advertise it like a controller left plugged in.
   */
  const assertVirtualPad = useCallback(() => {
    if (typeof navigator === "undefined") return;
    // The same test that decides whether the pad is DRAWN, minus `hidden` — a
    // collapsed overlay does not unplug it. Gating on touch hardware alone would
    // advertise a joystick to every desktop with a touchscreen, and a game that
    // finds one stops offering the keyboard.
    if (!shouldShowTouchHud({
      maxTouchPoints: navigator.maxTouchPoints,
      coarsePrimary,
      lastPointer: getPointerKind(),
      mode: uiSettingsRef.current.touchMode,
      hidden: false,
    })) return;
    inputDevice.publishPad({ connected: true, buttons: 0, axes: [0, 0, 0, 0] }, "touch");
    inputDevice.commit({ immediate: true });
  }, [coarsePrimary]);

  // Mounted on every screen INCLUDING the library, which returns before the emulator
  // exists: the launch tap is the evidence, and it has to be in before the guest
  // enumerates its devices.
  useEffect(() => {
    const uninstall = installPointerKindWatcher();
    const unsubscribe = subscribePointerKind((kind) => {
      pointerSourceRef.current = kind;
      setLastPointerKind(kind);
      assertVirtualPad();
    });
    return () => { uninstall(); unsubscribe(); };
  }, [assertVirtualPad]);

  const touchUiSignals = {
    maxTouchPoints: typeof navigator === "undefined" ? 0 : navigator.maxTouchPoints,
    coarsePrimary,
    lastPointer: lastPointerKind,
    mode: uiSettings.touchMode,
    hidden: controlsHidden,
  };
  const showTouchControls = shouldShowTouchUi(touchUiSignals);
  const showTouchHud = shouldShowTouchHud(touchUiSignals);
  const activeLayout = useActiveLayout(
    gameId,
    manifestTouch,
    () => globalInputView,
    workerStatus === "ready" && uiSettings.touchMode !== "off",
  );
  // Live pause state for the long-lived I/O effect's callbacks. Read via ref so
  // toggling pause does NOT tear down and recreate the whole worker/input/audio
  // effect (see the core-I/O effect's deps) — only this cheap sync effect runs.
  const isPausedRef = useRef(false);
  const gameRunningRef = useRef(false);

  // Patch helper: SettingsDrawer (and the old controls) hand back partial UiSettings updates.
  const handleUiChange = useCallback((patch: Partial<UiSettings>) => {
    setUiSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  // Game selection via URL param: ?game=revolt  (special: ?game=dev → bare emulator)
  const gameIdFromUrl = useMemo(
    () => new URLSearchParams(window.location.search).get("game"),
    [],
  );
  const selectedGame = useMemo<GameEntry | null>(() => {
    if (!gameIdFromUrl) return null;
    if (gameIdFromUrl === "dev") {
      return { id: "dev", name: "Dev", subtitle: "", wgbUrl: "", coverUrl: "", description: "", year: "", genre: "" };
    }
    // Catalog still fetching — don't treat as "unknown game" yet.
    if (gamesCatalog === null) return null;
    return gamesCatalog.find((g) => g.id === gameIdFromUrl) ?? null;
  }, [gamesCatalog, gameIdFromUrl]);
  // UI shell while catalog resolves: mount canvas/worker immediately on ?game=<id>
  // instead of returning null (which left canvasRef unset and the worker init effect
  // never re-ran once the catalog arrived).
  const displayGame = useMemo<GameEntry | null>(() => {
    if (!gameIdFromUrl) return null;
    if (selectedGame) return selectedGame;
    if (gameIdFromUrl === "dev") {
      return { id: "dev", name: "Dev", subtitle: "", wgbUrl: "", coverUrl: "", description: "", year: "", genre: "" };
    }
    return {
      id: gameIdFromUrl,
      name: "Loading…",
      subtitle: "",
      wgbUrl: "",
      coverUrl: "",
      description: "",
      year: "",
      genre: "",
    };
  }, [gameIdFromUrl, selectedGame]);
  const gameDisplayName = bundleDisplayName ?? displayGame?.name ?? "Game";
  // "Remember for this game" key and what a friend's link can carry (network-config.ts).
  const consentGameKey = gameId ?? (displayGame && displayGame.id !== "dev" ? displayGame.id : null) ?? bundleDisplayName ?? null;
  useEffect(() => {
    consentGameKeyRef.current = consentGameKey;
    // The game may never ask again: the network button is where the kept answer is taken back.
    if (consentGameKey && loadRememberedConsent(consentGameKey)) setNetworkTouched(true);
    syncConsentStance();
  }, [consentGameKey, syncConsentStance]);
  const shareableGame = useMemo(() => ({
    catalogId: selectedGame && selectedGame.id !== "dev" && !hasImportedBundle ? selectedGame.id : undefined,
    publicLoadUrl: selectedGame?.id === "dev" && !hasImportedBundle
      ? publicLoadUrl(new URLSearchParams(window.location.search).get("load"), window.location.origin) : undefined,
  }), [selectedGame, hasImportedBundle]);
  const networkDialogOpen = !!consentRequest || networkPanelOpen;
  useHostModal("networkConsent", networkDialogOpen, { caption: consentRequest ? "Play over the network?" : "Network" });
  // Harness: answer the permission prompt without clicking (`networkConsent` verb).
  const networkConsentApiRef = useRef({ handleConsentConnect, handleConsentNotNow, consentRequest });
  networkConsentApiRef.current = { handleConsentConnect, handleConsentNotNow, consentRequest };
  useEffect(() => {
    (window as any).__bsNetworkConsent = {
      state: () => ({ waiting: !!networkConsentApiRef.current.consentRequest, reason: networkConsentApiRef.current.consentRequest?.reason ?? null,
        hint: networkHintShownRef.current, decision: consentPresetOfflineRef.current ? "denied" : consentDecisionRef.current, status: networkStatusRef.current }),
      answer: (choice: string, room?: string, serverUrl?: string) => {
        const api = networkConsentApiRef.current;
        if (choice === "offline") {
          if (!api.consentRequest) consentPresetOfflineRef.current = true;
          api.handleConsentNotNow(false);
          return { answered: "offline" };
        }
        const hint = networkSuggestion(window.location.search, window.location.hash, networkRef.current);
        const config = normalizeNetworkConfig({ serverUrl: serverUrl ?? hint.serverUrl, room: room ?? (choice === "join" ? hint.room : generateRoomName()) });
        if (!config) throw new Error("no room");
        api.handleConsentConnect(config, false);
        return { answered: choice, room: config.room, serverUrl: config.serverUrl };
      },
    };
    return () => { delete (window as any).__bsNetworkConsent; };
  }, []);
  const browserSupport = useMemo(() => detectBrowserSupport(), []);
  // A deployment may admit only the browser it was rehearsed on (see deployment-config).
  // undefined = policy not loaded yet; null = allowed.
  const [policyBlock, setPolicyBlock] = useState<string | null | undefined>(undefined);
  const physicalKeysRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    loadDeploymentConfig().then(
      (cfg) => {
        if (cancelled) return;
        physicalKeysRef.current = cfg.keyMap === "physical";
        setPolicyBlock(browserPolicyBlock(cfg, browserSupport.detectedBrowser));
      },
      () => { if (!cancelled) setPolicyBlock(null); },
    );
    return () => { cancelled = true; };
  }, [browserSupport.detectedBrowser]);
  const browserUnsupportedMessage = useMemo(() => {
    if (policyBlock) return policyBlock;
    if (browserSupport.supported) return null;
    const missing = browserSupport.missing.join(", ");
    return `This browser is missing features required to run BottleShip: ${missing}. Detected browser: ${browserSupport.detectedBrowser}. Please use an up-to-date Google Chrome or Safari 26+.`;
  }, [browserSupport, policyBlock]);

  const [webgpuProbe, setWebgpuProbe] = useState<WebGPUProbeResult | null>(null);
  useEffect(() => {
    if (!browserSupport.supported) return;
    let cancelled = false;
    probeWebGPU().then(
      (r) => { if (!cancelled) setWebgpuProbe(r); },
      // Never let the probe itself wedge the app — treat an unexpected throw as "usable".
      () => { if (!cancelled) setWebgpuProbe({ ok: true, stage: "ok", reason: "", hints: [] }); },
    );
    return () => { cancelled = true; };
  }, [browserSupport.supported]);

  const webgpuBlocked = useMemo(() => webgpuProbe !== null && !webgpuProbe.ok &&
    webgpuProbe.stage !== "no-api" && !canPresentWithWebGL2(), [webgpuProbe]);
  // policyBlock === undefined means the deployment policy has not resolved yet — hold
  // launching until it has, or a restricted browser gets a game started before we know.
  const launchBlocked = !browserSupport.supported || webgpuBlocked || policyBlock !== null;

  // Auto-load game once worker is ready. Registered games load their wgbUrl; dev mode
  // stays manual UNLESS Add-Game handed us a bundle via ?load=<url> (BYO drop / URL).
  const autoLoadDoneRef = useRef(false);
  useEffect(() => {
    if (launchBlocked) return;
    if (!selectedGame || workerStatus !== "ready" || autoLoadDoneRef.current) return;
    const params = new URLSearchParams(window.location.search);
    const loadParam = params.get("load");
    const ingest = params.get("ingest");
    if (selectedGame.id === "dev" && !loadParam && !ingest) return;
    // Registered games: wait until games-catalog.json resolves wgbUrl.
    if (selectedGame.id !== "dev" && !selectedGame.wgbUrl) return;
    autoLoadDoneRef.current = true;

    if (selectedGame.id === "dev" && ingest) {
      // BYO installer(s) staged to OPFS _ingest/ by the Add-Game flow — read them back and
      (async () => {
        try {
          const root = await navigator.storage.getDirectory();
          const bottleship = await root.getDirectoryHandle("bottleship");
          const ingestDir = await bottleship.getDirectoryHandle("_ingest");
          const files: File[] = [];
          for await (const [, handle] of (ingestDir as any).entries()) {
            if (handle.kind === "file") files.push(await (handle as FileSystemFileHandle).getFile());
          }
          if (files.length === 0) throw new Error("no staged files found");
          ensurePersistentStorageRequested();
          canvasRef.current?.focus();
          setIsLoadingApp(true);
          setErrorMessage(null);
          setExitInfo(null); // Fresh load supersedes a prior exit/crash overlay
          exitInfoRef.current = null;
          setBundleDisplayName(null);
          setLoadingProgress({ phase: "loading", percent: 0, label: "" });
          globalWorker?.postMessage(
            files.length === 1
              ? { type: "load_bundle", blob: files[0] }
              : { type: "load_bundle", blobs: files },
          );
        } catch (err) {
          setErrorMessage(`Failed to load staged files: ${err instanceof Error ? err.message : String(err)}`);
          setIsLoadingApp(false);
          setLoadingProgress(null);
        }
      })();
      return;
    }

    (window as any).loadApp?.(
      selectedGame.id === "dev" ? loadParam : selectedGame.wgbUrl,
      { preload: selectedGame.preload === true, io: selectedGame.io },
    );
    // launchBlocked, not its inputs: the deployment policy resolves asynchronously and
    // may be the LAST of them to arrive. Depending on the others only, the one run that
    // saw a blocked launch would also be the last, and the game would never start.
  }, [launchBlocked, selectedGame, workerStatus]);

  // Show an indeterminate "Booting emulator" overlay for games that auto-launch
  // while the worker initializes the CPU backend. Bundle progress starts once the worker is ready.
  useEffect(() => {
    if (!browserSupport.supported || !displayGame) return;
    const params = new URLSearchParams(window.location.search);
    const willLaunch = displayGame.id !== "dev" || params.get("load") || params.get("ingest");
    if (!willLaunch) return;
    if (workerStatus === "ready" || workerStatus === "error" || errorMessage || exitInfo) return;
    // Don't clobber an in-flight load — only seed the overlay if nothing is showing yet.
    setLoadingProgress((prev) => prev ?? { phase: "init", percent: 0, indeterminate: true });
  }, [browserSupport.supported, displayGame, workerStatus, errorMessage, exitInfo]);

  // Clear the launch-overlay fade-out timer on unmount (avoid a stray setState after teardown).
  useEffect(() => () => {
    if (loadingFadeTimerRef.current !== null) window.clearTimeout(loadingFadeTimerRef.current);
  }, []);

  // BYO bundles the user added live in OPFS wgb-cache/ — surface them in the library.
  // Exclude cached copies of built-in games so they don't show twice.
  const refreshAddedGames = useCallback(() => {
    const exclude = new Set((gamesCatalog ?? []).map((g) => (g.wgbUrl.split("/").pop() ?? "").toLowerCase()));
    listAddedGames(exclude).then(setAddedGames).catch(() => setAddedGames([]));
  }, [gamesCatalog]);
  useEffect(() => {
    if (!gameIdFromUrl) refreshAddedGames();
  }, [gameIdFromUrl, refreshAddedGames]);

  // Pointer lock state for FPS-style relative mouse input
  const pointerLockedRef   = useRef(false);
  // Cooldown after exitPointerLock — browser rejects re-acquire for ~1 frame after exit
  const pointerLockCooldownRef = useRef(false);
  /** Which kind of pointer is driving us; decides how relative intent is delivered. */
  const pointerSourceRef = useRef<PointerKind>(getPointerKind() ?? "mouse");
  // Right Ctrl deliberately released the lock — suppress auto re-acquire until the next
  // explicit re-engage gesture (a canvas click).
  const userReleasedLockRef = useRef(false);
  /**
   * Pending guest-driven release (updatePointerLockIntent's `else if`) — cancelled if
   * intent returns before it fires. A title that toggles exclusive DirectInput
   * acquisition on hover — unacquiring so a text-entry panel reads a normal caret
   * cursor, reacquiring the instant the pointer leaves it — is faithful to real
   * Windows, where that toggle is instantaneous and invisible. Pointer Lock is not:
   * every engage shows the browser's own "press Esc to exit" banner. Requiring the
   * drop to SUSTAIN past POINTER_LOCK_RELEASE_SUSTAIN_MS before acting on it costs
   * nothing visible while it waits — guest-cursor.ts's renderer draws the guest's
   * pointer from the same tracked absolute position regardless of lock state, and
   * writePointer's locked branch still forwards button state, so a click lands
   * correctly even if it arrives before the sustain timer fires. A steady back-and-
   * forth graze across the panel's edge keeps re-arming this timer and so never once
   * releases the lock; only an actual stop (or a deliberate Right-Ctrl/ESC, neither of
   * which goes through this path) does.
   */
  const pointerLockReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Host F11 fullscreen — ref so the mount-stable input effect can call it. */
  const toggleFullscreenRef = useRef<() => void>(() => {});
  /** Reads the host pointer as motion whenever the guest has moved its own pointer out
   *  from under it (SetCursorPos) — the no-Pointer-Lock half of the one-position rule. */
  const hostPointerTrackRef = useRef(new HostPointerTrack());

  const requestPointerLockSafe = (canvas: HTMLCanvasElement) => {
    if (pointerLockCooldownRef.current) return;
    // Allow-list, not a !== "touch" deny-list: a pen reports "pen" and has neither
    // Pointer Lock nor meaningful movementX/Y, so it belongs on the touch transport.
    if (pointerSourceRef.current !== "mouse") return;
    const req = canvas.requestPointerLock as (opts?: { unadjustedMovement?: boolean }) => Promise<void> | void;
    hostPointerTrackRef.current.markLockForSession();
    Promise.resolve(req.call(canvas, { unadjustedMovement: true })).catch(() => {
      // Options unsupported (older Chromium) — retry bare.
      Promise.resolve(canvas.requestPointerLock()).catch(() => {});
    });
  };

  // Exclusive DI / ShowCursor(hide) often arrives OUTSIDE a user gesture, so the
  // opportunistic requestPointerLock in updatePointerLockIntent fails silently and
  // the title keeps absolute edge-clamped mouse until the next canvas click. Arm a
  // capture-phase window listener so the next trusted activation anywhere on the game
  // stage (fire click, a click on a touch/status overlay) still engages lock — not only
  // a pointerdown the canvas itself receives.
  const pointerLockGestureHandlerRef = useRef<((e: PointerEvent) => void) | null>(null);
  const armPointerLockGesture = () => {
    if (pointerLockGestureHandlerRef.current) return;
    // Stays armed until the lock actually engages. Disarming on the first activation
    // assumed the request succeeds, and it often does not — the browser rejects a
    // re-acquire for over a second after a user-initiated exit (ESC), which is exactly
    // when this is armed. One rejected attempt would otherwise retire the gesture and
    // leave a title steering by motion with an absolute cursor for the rest of the run.
    const onActivate = (e: PointerEvent) => {
      const c = canvasRef.current;
      if (!c || userReleasedLockRef.current || pointerLockedRef.current) return;
      if (!relativeIntent.get()) return;
      // Scoped to the game stage (canvas + its overlays). Since this stays armed until
      // the lock engages, an unscoped handler would grab the pointer on every click on
      // the host shell's own buttons and menus and make them unusable mid-game.
      const target = e.target as Node | null;
      const stage = panelRef.current;
      if (!target || !(target === c || stage?.contains(target))) return;
      requestPointerLockSafe(c);
    };
    pointerLockGestureHandlerRef.current = onActivate;
    window.addEventListener("pointerdown", onActivate, true);
  };
  const disarmPointerLockGesture = () => {
    const handler = pointerLockGestureHandlerRef.current;
    if (!handler) return;
    pointerLockGestureHandlerRef.current = null;
    window.removeEventListener("pointerdown", handler, true);
  };

  /** Gives the pointer back to the page at once. */
  const releasePointerLock = () => {
    if (pointerLockReleaseTimerRef.current) {
      clearTimeout(pointerLockReleaseTimerRef.current);
      pointerLockReleaseTimerRef.current = null;
    }
    if (document.pointerLockElement) {
      pointerLockCooldownRef.current = true;
      document.exitPointerLock();
      setTimeout(() => { pointerLockCooldownRef.current = false; }, 32);
    }
    disarmPointerLockGesture();
  };

  // Pointer Lock is the MOUSE transport for relative intent. Engaging always requires a
  // user gesture, so when not yet locked we only attempt an opportunistic acquire
  // (succeeds inside a gesture, otherwise armed for the next click via handlePointerDown).
  // Releasing waits for the drop to SUSTAIN (see pointerLockReleaseTimerRef) rather than
  // acting on every momentary one. The touch transport subscribes to the same store
  // independently.
  const updatePointerLockIntent = () => {
    const wants = relativeIntent.get();
    if (wants) {
      if (pointerLockReleaseTimerRef.current) {
        clearTimeout(pointerLockReleaseTimerRef.current);
        pointerLockReleaseTimerRef.current = null;
      }
      const c = canvasRef.current;
      if (pointerLockedRef.current) {
        // A new game can claim a lock that the browser has yet to release.
        hostPointerTrackRef.current.markLockForSession();
      } else if (c && document.hasFocus() && !userReleasedLockRef.current) {
        requestPointerLockSafe(c);
        armPointerLockGesture();
      }
    } else if (document.pointerLockElement) {
      if (!pointerLockReleaseTimerRef.current) {
        pointerLockReleaseTimerRef.current = setTimeout(() => {
          pointerLockReleaseTimerRef.current = null;
          if (!relativeIntent.get() && document.pointerLockElement) releasePointerLock();
        }, POINTER_LOCK_RELEASE_SUSTAIN_MS);
      }
    } else {
      disarmPointerLockGesture();
    }
  };

  // The dialog is answered with the real pointer, so the guest's relative-mouse claim
  // (and with it Pointer Lock) waits while one is up. A file dialog gets a new state with every
  // folder, and dropping the hold for a moment would let the guest take the pointer back.
  // updatePointerLockIntent reads only refs and the store, so whichever render's copy runs here
  // does the same thing.
  const pageDialog = helpTopics !== null || messageBox !== null || fileDialog !== null;
  useEffect(() => {
    if (!pageDialog) return;
    relativeIntent.setHostHold(true);
    releasePointerLock();
    return () => {
      relativeIntent.setHostHold(false);
      updatePointerLockIntent();
    };
  }, [pageDialog]);

  const sabAvailable = typeof SharedArrayBuffer !== "undefined";
  const isolated = typeof crossOriginIsolated !== "undefined" && crossOriginIsolated === true;
  const secureContext = typeof window !== "undefined" ? window.isSecureContext : true;

  const statusLabel = useMemo(() => {
    if (!browserSupport.supported) return "Unsupported browser";
    if (!sabAvailable) return "SharedArrayBuffer unavailable";
    if (!isolated) return "Cross-origin isolation disabled";
    if (workerStatus === "ready") return "Worker ready";
    if (workerStatus === "error") return "Worker error";
    return "Worker starting";
  }, [browserSupport.supported, sabAvailable, isolated, workerStatus]);

  const resolutionRef = useRef({ width: 0, height: 0 });
  /**
   * Where the guest picture actually sits inside the canvas BACKING BUFFER, published by
   * the worker (present-geometry). Under aspectMode pillarbox/integer the picture is a
   * sub-rect with bars around it, so every host<->guest coordinate mapping has to go
   * through this rather than assuming the buffer IS the guest screen.
   */
  const presentRectRef = useRef<PublishedPresentRect | null>(null);
  /** The canvas element's CSS rect narrowed to the presented picture — the worker's own
   *  inverse, measured against the backing size THIS side last asked for. */
  const toContentRect = useCallback((rect: HostRect | null): HostRect | null => (
    contentRectFromPresentRect(rect, presentRectRef.current,
      resolutionRef.current.width, resolutionRef.current.height)
  ), []);

  useEffect(() => {
    setHapticsEnabled(uiSettings.touchHaptics);
    presentModeRef.current = uiSettings.presentMode;
    uiSettingsRef.current = uiSettings;
    // Apply audio output prefs live (the engine stores them even if its graph isn't built yet).
    audioEngine?.setMasterVolume(uiSettings.masterVolume);
    audioEngine?.setMuted(uiSettings.muted);
    try {
      localStorage.setItem(UI_SETTINGS_STORAGE_KEY, JSON.stringify(uiSettings));
    } catch {
      // ignore localStorage errors in restricted contexts
    }
  }, [uiSettings]);

  // `assertVirtualPad` intentionally survives a collapsed touch overlay so games
  // that enumerate once still see a controller. "Off" is different: it is an
  // explicit unplug request and must clear that source even when no control layer
  // is mounted to perform its normal detach cleanup.
  useEffect(() => {
    if (uiSettings.touchMode === "off") {
      inputDevice.releaseSource("touch");
      inputDevice.commit({ immediate: true });
      return;
    }
    assertVirtualPad();
  }, [assertVirtualPad, uiSettings.touchMode]);

  // Keep the pause ref current for the core-I/O effect's callbacks (audio-resume
  // gating). Isolated so pause/resume toggles this cheap effect instead of
  // re-running the monolithic worker/input/audio setup.
  useEffect(() => {
    isPausedRef.current = isPaused;
  }, [isPaused]);
  useEffect(() => {
    gameRunningRef.current = workerStatus === "ready" && !isPaused && !loadingProgress && !errorMessage && !exitInfo;
  }, [workerStatus, isPaused, loadingProgress, errorMessage, exitInfo]);

  // Push the display pacing policy to the worker on change and once the worker is ready.
  // (Re-applied per game load via the loading "done" handler, since present mode resets with
  // the presenter.) For blend mode the ddraw presenter must exist, so the worker no-ops it
  // gracefully until a game is presenting.
  useEffect(() => {
    if (workerStatus !== "ready") return;
    globalWorker?.postMessage({ type: "set_present_mode", mode: uiSettings.presentMode });
  }, [uiSettings.presentMode, workerStatus]);

  // Apply a quality control change: re-validate through mergeQuality (clamps/snaps), update
  // state. Persistence + worker posting are handled by the effect below (single funnel so the
  // re-send-on-load path posts the same object the slider/select path does).
  const handleQualityChange = useCallback((patch: Partial<QualityConfig>) => {
    setQuality((prev) => mergeQuality(prev, patch));
  }, []);

  // Settings-window handlers (shared by the library + in-game drawers).
  const handleToggleStatsOverlay = useCallback((enabled: boolean) => {
    setStatsOverlayEnabled(enabled);
  }, []);
  // The library settings can change this before the game worker even exists.
  useEffect(() => {
    if (workerStatus === "ready") {
      globalWorker?.postMessage({ type: "toggle_stats_overlay", enabled: statsOverlayEnabled, host: true });
    }
  }, [statsOverlayEnabled, workerStatus]);
  const handleToggleLogStreaming = useCallback((enabled: boolean) => {
    setLoggingEnabled(enabled);
    try {
      localStorage.setItem("bottleship_logging_enabled", String(enabled));
    } catch {
      // ignore localStorage errors in restricted contexts
    }
  }, []);
  const handleResetSettings = useCallback(() => {
    setUiSettings({ ...DEFAULT_UI_SETTINGS });
    handleSettingsNetworkChange(null);
    setQuality({ ...DEFAULT_QUALITY });
  }, [handleSettingsNetworkChange]);

  // Persist the full quality object + keep the ref current (for the load-"done" re-send) and
  // push it to the worker whenever it changes or the worker becomes ready.
  useEffect(() => {
    qualityRef.current = quality;
    try {
      localStorage.setItem(QUALITY_STORAGE_KEY, serializeStoredQuality(quality));
    } catch {
      // ignore localStorage errors in restricted contexts
    }
    if (workerStatus !== "ready") return;
    globalWorker?.postMessage({ type: "set_quality", quality });
  }, [quality, workerStatus]);

  const fullscreenAspect = useMemo(
    () => fullscreenAspectSize(uiSettings.fullscreenAspect, guestResolution),
    [uiSettings.fullscreenAspect, guestResolution.width, guestResolution.height],
  );

  const integerScaleSize = useMemo(() => {
    const guestW = Math.max(1, guestResolution.width);
    const guestH = Math.max(1, guestResolution.height);
    const viewW = Math.max(1, viewportSize.width);
    const viewH = Math.max(1, viewportSize.height);
    const scale = Math.max(1, Math.floor(Math.min(viewW / guestW, viewH / guestH)));
    return { width: guestW * scale, height: guestH * scale, scale };
  }, [guestResolution.width, guestResolution.height, viewportSize.width, viewportSize.height]);

  useEffect(() => {
    const syncViewportSize = () => {
      const vv = window.visualViewport;
      const width = Math.max(1, Math.floor(vv?.width ?? window.innerWidth));
      const height = Math.max(1, Math.floor(vv?.height ?? window.innerHeight));
      setViewportSize({ width, height });
    };

    syncViewportSize();
    window.addEventListener("resize", syncViewportSize);
    window.visualViewport?.addEventListener("resize", syncViewportSize);
    document.addEventListener("fullscreenchange", syncViewportSize);

    return () => {
      window.removeEventListener("resize", syncViewportSize);
      window.visualViewport?.removeEventListener("resize", syncViewportSize);
      document.removeEventListener("fullscreenchange", syncViewportSize);
    };
  }, []);

  useEffect(() => {
    if (!browserSupport.supported || !sabAvailable || !isolated) return;

    const canvas = canvasRef.current;
    if (!canvas) return;

    // The guest pointer has exactly one renderer (see ./guest-cursor). Position comes
    // from the SAB the GUEST reads, not from inputDevice's copy: touch, harness injection
    // and guest warps all publish there, and the drawn pointer must sit where the game
    // believes the pointer is, whoever moved it.
    const guestCursor = new GuestCursorRenderer({
      getPosition: () => {
        // A software D3D device cursor is a sprite the runtime moves on its own; the OS
        // pointer never followed it, so the worker has to tell us where it is.
        const sprite = deviceCursorPosRef.current;
        if (sprite) return sprite;
        const view = globalInputView;
        return view ? { x: view[INPUT_INDEX.mouseX]!, y: view[INPUT_INDEX.mouseY]! } : null;
      },
      getGeometry: () => {
        const rect = liveContentRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return null;
        const origin = panelRectRef.current;
        const space = pointerSpace();
        return {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          originLeft: origin?.left ?? 0,
          originTop: origin?.top ?? 0,
          spaceLeft: space.x,
          spaceTop: space.y,
          spaceWidth: space.width,
          spaceHeight: space.height,
        };
      },
    });
    guestCursor.attach(cursorCanvasRef.current);
    ((window as any).__BS__ ??= {}).cursorOverlay = guestCursor.status;
    // Why the pointer is (not) locked, in one read. The decision spans three layers —
    // the guest's claim, this store, and the browser's gesture rules — and a screenshot
    // shows none of them: a title steering by motion with no lock looks exactly like one
    // whose camera is broken.
    ((window as any).__BS__ ??= {}).relativeMouse = () => ({
      intent: relativeIntent.get(),
      reasons: relativeIntent.reasons(),
      locked: !!document.pointerLockElement,
      userReleased: userReleasedLockRef.current,
      focus: document.hasFocus(),
    });

    // Pointer Lock fires no enter/leave and confines the pointer to the canvas by
    // definition, so it counts as inside — that is a statement about the HOST pointer's
    // whereabouts, not a branch in the drawing path.
    // The guest's pointer is drawn over the guest's screen and nowhere else; the letterbox
    // gets the host's own pointer back. Presence is a HIT TEST, not an enter/leave flag:
    // pointerleave does not arrive when the mouse crosses the border fast or with a button
    // held (the canvas keeps pointer capture), and a stale flag leaves our pointer painted
    // on the picture while the OS one is already out on the black — two cursors at once.
    const syncCursorPresence = () => {
      guestCursor.setPointerInside(isPointerOverCanvasRef.current || pointerLockedRef.current);
    };

    // The ONLY layout read in the pointer path. Everything downstream (mouse mapping,
    // touch driver, cursor renderer) reads these cached rects, so they must be re-taken
    // on every event that can move the canvas: window/visualViewport resize, viewport
    // pan, fullscreen, the canvas ResizeObserver, and a guest resolution change.
    const measureRects = () => {
      canvasRectRef.current = canvas.getBoundingClientRect();
      contentRectRef.current = toContentRect(canvasRectRef.current);
      panelRectRef.current = panelRef.current?.getBoundingClientRect() ?? null;
    };
    // Self-checking cache: a guest mode switch (800x600 → 640x480) resizes the canvas
    // between the events that refresh the rects, and a stale rect silently rescales every
    // mapped position — the pointer then tracks a screen the guest no longer has.
    // clientWidth costs nothing unless layout is already dirty, which is exactly when the
    // cached value is wrong; getBoundingClientRect would FORCE that flush every time.
    const liveCanvasRect = (): DOMRect | null => {
      const rect = canvasRectRef.current;
      if (!rect
          || Math.abs(rect.width - canvas.clientWidth) > 0.5
          || Math.abs(rect.height - canvas.clientHeight) > 0.5) {
        measureRects();
        return canvasRectRef.current;
      }
      return rect;
    };
    /** liveCanvasRect narrowed to the presented picture — the mapping space. */
    const liveContentRect = () => {
      const rect = liveCanvasRect();
      if (!rect) return null;
      return contentRectRef.current ?? rect;
    };
    // The guest is addressed in this space, and the device clamps every publication
    // against it. Established here, not on the first pointer event: a guest SetCursorPos
    // can arrive before the user has touched anything, and 1x1 bounds warp it to (0,0).
    const syncPointerBounds = () => {
      inputDevice.setPointerBounds(pointerSpace());
    };
    const captureRects = () => {
      measureRects();
      syncPointerBounds();
      guestCursor.sync();
    };

    // 1. Initialize Worker (only once)
    if (!globalWorker) {
      globalWorker = new SessionWorker(new Worker(
        new URL("../worker/emulator.worker.ts", import.meta.url),
        { type: "module" }
      ));

      const cpuQuery = new URLSearchParams(window.location.search);
      if (cpuQuery.get("engine") === "wwt-hle" || cpuQuery.has("wwtMode") ||
          cpuQuery.has("wwtMemory") || cpuQuery.has("wwtLinkage")) {
        globalWorker.postMessage({
          type: "set_cpu_backend", backend: "wwt", mode: cpuQuery.get("wwtMode"),
          memory: cpuQuery.get("wwtMemory"), linkage: cpuQuery.get("wwtLinkage"),
        });
      }

      // Expose worker to console for debugging
      (window as any).worker = globalWorker;

      // Harness session of this tab (?bs=<name>): the worker returns disk paths for the
      // dumps it emits, and those must name the session's own directory — an agent sent
      // to logs/debug/ while its PNG went to logs/alpha/debug/ reads a sibling's evidence.
      globalWorker.postMessage({ type: "set_session", session: sessionFromLocation(window.location.search) });
      // The network stays down until the game needs it and the user agrees: no relay
      // sees this page's address before that (see network-consent.ts).
      consentHandlersRef.current.syncConsentStance();
      globalWorker.postMessage({ type: "set_apple_mobile", told: isAppleMobile(navigator) });
      const jitPolicy = resolveHostJitPolicy({
        userAgent: navigator.userAgent,
        maxTouchPoints: navigator.maxTouchPoints,
        search: window.location.search,
      });
      globalWorker.postMessage({ type: "set_jit_policy", mode: jitPolicy.mode, reason: jitPolicy.reason });
      if (jitPolicy.reason !== "default") console.info(`[bs] JIT ${jitPolicy.mode} (${jitPolicy.reason}); ?jit=1 forces it on`);

      // A self re-exec asked us to reload (see the "reexec" message). Hand the worker the
      // launcher's command line BEFORE any bundle load — it replaces the manifest's `args`
      // for exactly this boot. Consumed here so a later manual F5 boots normally again.
      try {
        const pendingReExec = sessionStorage.getItem(REEXEC_KEY);
        if (pendingReExec) {
          sessionStorage.removeItem(REEXEC_KEY);
          const { args, url, layers, image, patches, inherited } = JSON.parse(pendingReExec) as
            { args: string; url: string | null; layers?: string[]; image?: string | null; patches?: unknown[] | null; inherited?: unknown[] | null };
          globalWorker.postMessage({
            type: "set_boot_args", args, image: image ?? null,
            patches: patches ?? null, inherited: inherited ?? null,
          });
          console.info("[bs] re-exec boot:", image ?? "(manifest entrypoint)", args, url ? `(url ${url})` : "");
          if (url) reExecBundle = { url, layers };
        }
      } catch { /* corrupt/no pending re-exec */ }

      // Before the debug flags, so one set there by hand still wins.
      if (loadUiSettings().savestates) globalWorker.postMessage({ type: "set_debug_flag", key: "__savestates", value: true });

      // Persisted debug flags (e.g. __noHeapSlab to A/B the WASM heap slab). Replayed to
      // the worker on EVERY page load BEFORE any game loads, so a toggle survives F5.
      // Set from the console: dbgFlag('__noHeapSlab', true)  → persists + applies live.
      // localStorage is origin-wide, so a flag set for one ?bs=<name> tab would otherwise
      // leak into every parallel agent's tab. Session-scoped flags win over global ones.
      const session = sessionFromLocation(window.location.search);
      const flagKeys = session ? ["bs_debug_flags", `bs_debug_flags:${session}`] : ["bs_debug_flags"];
      try {
        const merged: Record<string, unknown> = {};
        for (const [index, k] of flagKeys.entries()) {
          const flags = JSON.parse(localStorage.getItem(k) || "{}") as Record<string, unknown>;
          // Host-tool execution is a per-harness-session capability. Never replay a stale
          // origin-wide value, including when this page has no session at all.
          if (index === 0) delete flags.__hostTools;
          Object.assign(merged, flags);
        }
        for (const [key, value] of Object.entries(merged)) {
          globalWorker.postMessage({ type: "set_debug_flag", key, value });
        }
        if (Object.keys(merged).length) console.info("[bs] replayed debug flags:", merged);
      } catch { /* corrupt/no flags */ }
      const linkage = cpuQuery.get("wwtLinkage");
      if (linkage === "full" || linkage === "page-local") {
        globalWorker.postMessage({type: "set_debug_flag", key: "__wwtPeAotLinkage", value: linkage});
      }
      const aot = cpuQuery.get("wwtAot")?.trim().toLowerCase();
      if (aot) {
        const modules = aot.split(",").map(name => name.trim()).filter(Boolean);
        globalWorker.postMessage({
          type: "set_debug_flag", key: "__wwtPeAot",
          value: aot === "learn" || aot === "auto" ? aot : aot === "on" ? true : aot === "off" ? false : modules,
        });
      }
      (window as any).dbgFlag = (key: string, value: unknown, opts?: { scope?: "session" | "global" }) => {
        if (key === "__hostTools" && !session) {
          throw new Error("dbgFlag('__hostTools', ...): a ?bs=<session> URL is required");
        }
        const store = key === "__hostTools"
          ? `bs_debug_flags:${session}`
          : (opts?.scope === "session" && session ? `bs_debug_flags:${session}` : "bs_debug_flags");
        const flags = JSON.parse(localStorage.getItem(store) || "{}");
        if (value === undefined || value === null) delete flags[key]; else flags[key] = value;
        localStorage.setItem(store, JSON.stringify(flags));
        globalWorker?.postMessage({ type: "set_debug_flag", key, value });
        return { [key]: value, store, note: "persisted; takes effect on next game load" };
      };

      // AI-agent harness facade: window.__BS__.harness. Thin page-side
      // forwarder over harness_rpc + the normalized event bus; logic lives in the
      // worker HarnessService. Coexists with the legacy window.dbg Proxy below.
      installHarnessFacade(globalWorker, () => globalInputView);

      // Guest debugger bridge: window.dbg.<cmd>(...args) -> worker {type:"dbg"} ->
      // handleDbgCommand() -> wasm dbg_* primitives. Output flows back via console.
      // Usage: dbg.enable(); dbg.bp("0x1309e110"); dbg.stepOnBp(300); then load the game.
      //
      // Dialog instrumentation: the worker posts {type:"dbg_event"} for dialog enumeration
      // (dlgList) and live dialog appearance (dialogShow). We buffer the latest per event so
      // loops can drive game launchers without the worker DevTools:
      //   const d = await window.dbg.waitForEvent("dialogShow");   // catch a launcher dialog
      //   window.dbg.dlgClick("Play Game");                        // faithful click (by title)
      // window.dbg.lastEvent("dlgList") reads the most recent enumeration after dbg.dlgList().
      const dbgLastEvents: Record<string, any> = {};
      const dbgWaiters: Record<string, Array<(d: any) => void>> = {};
      globalWorker?.addEventListener("message", (ev: MessageEvent) => {
        const m = ev.data;
        if (m?.type !== "dbg_event") return;
        dbgLastEvents[m.event] = m.data;
        const ws = dbgWaiters[m.event];
        if (ws && ws.length) {
          dbgWaiters[m.event] = [];
          for (const w of ws) w(m.data);
        }
      });
      (window as any).dbg = new Proxy(
        {},
        {
          get: (_t, cmd: string) => {
            if (cmd === "waitForEvent") {
              return (name: string, timeoutMs = 60000) =>
                new Promise((resolve) => {
                  let done = false;
                  const finish = (d: any) => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    resolve(d);
                  };
                  const timer = setTimeout(() => finish(null), timeoutMs);
                  (dbgWaiters[name] ??= []).push(finish);
                });
            }
            if (cmd === "lastEvent") return (name: string) => dbgLastEvents[name] ?? null;
            return (...args: any[]) => globalWorker?.postMessage({ type: "dbg", cmd, args });
          },
        }
      );

      // Convenience function: getPixelStats() - returns promise with GetPixel statistics
      (window as any).getPixelStats = () => {
        return new Promise((resolve) => {
          const handler = (e: MessageEvent) => {
            if (e.data?.type === "get_pixel_stats") {
              globalWorker!.removeEventListener("message", handler);
              console.table(e.data.stats);
              resolve(e.data.stats);
            }
          };
          globalWorker!.addEventListener("message", handler);
          globalWorker!.postMessage({ type: "get_pixel_stats" });
        });
      };

      // dbg.snapshot() posts JSON back — usable from MCP without worker DevTools.
      (window as any).dbgSnapshot = () => {
        return new Promise((resolve, reject) => {
          const handler = (e: MessageEvent) => {
            if (e.data?.type === "dbg_snapshot") {
              globalWorker!.removeEventListener("message", handler);
              if (e.data.ok) resolve(e.data.data);
              else reject(new Error(e.data.error || "dbg snapshot failed"));
            }
          };
          globalWorker!.addEventListener("message", handler);
          globalWorker!.postMessage({ type: "dbg", cmd: "snapshot", args: [] });
        });
      };

      (window as any).dbgGalaxyReport = () => {
        return new Promise((resolve, reject) => {
          const handler = (e: MessageEvent) => {
            if (e.data?.type === "dbg_galaxy_report") {
              globalWorker!.removeEventListener("message", handler);
              if (e.data.ok) resolve(e.data.data);
              else reject(new Error(e.data.error || "galaxy report failed"));
            }
          };
          globalWorker!.addEventListener("message", handler);
          globalWorker!.postMessage({ type: "dbg", cmd: "galaxyReport", args: [] });
        });
      };

      (window as any).dbgHleReport = () => {
        return new Promise((resolve, reject) => {
          const handler = (e: MessageEvent) => {
            if (e.data?.type === "dbg_hle_report") {
              globalWorker!.removeEventListener("message", handler);
              if (e.data.ok) resolve(e.data.data);
              else reject(new Error(e.data.error || "hle report failed"));
            }
          };
          globalWorker!.addEventListener("message", handler);
          globalWorker!.postMessage({ type: "dbg", cmd: "hleReport", args: [] });
        });
      };

      // Enable log client for server logging (only in dev mode)
      getLogClient().enable();
    }
    const worker = globalWorker;
    const childSurface = new ChildSessionSurface(canvas, captureRects);

    // 2. Initialize SharedArrayBuffer (only once)
    if (!globalSab) {
      console.log('BottleShip: Initializing SharedArrayBuffer');
      globalSab = new SharedArrayBuffer(INPUT_BUFFER_SIZE);
      globalInputView = new Int32Array(globalSab);
      setIsBufferInitialized(true);
    }
    const inputBuffer = globalSab;
    // Redraw on publication, not only on the renderer's own frame: a motion commit is
    // itself rAF-coalesced and lands after our tick has already run, which would leave
    // the pointer a whole frame behind the position the guest was just handed.
    inputDevice.attach(globalInputView!, () => {
      globalWorker?.postMessage({ type: "input_tick" });
      guestCursor.sync();
    });
    assertVirtualPad();
    if (!audioEngine) {
      audioEngine = new AudioEngine();
      audioPauseSync = new AudioPauseSync(audioEngine);
      // Apply the persisted output prefs to the fresh engine (volume/mute are stored
      // and take effect when ensureReady() builds the master gain).
      audioEngine.setMasterVolume(uiSettingsRef.current.masterVolume);
      audioEngine.setMuted(uiSettingsRef.current.muted);
      // Diagnostics: the harness `audiocapture` taps the final mix through this.
      ((window as any).__BS__ ??= {}).audioEngine = audioEngine;
      if (sessionStorage.getItem(SOUND_LEDGER_KEY)) audioEngine.startSoundLedger();
    }
    // Resume the AudioContext on the first user gesture anywhere on the page (and
    // auto-recover from later browser suspensions). Without this the context stays
    // SUSPENDED under the autoplay policy → frozen AudioWorklet/SAB play cursor →
    // audio-gated guest logic silently stalls when autoplay policy blocks the AudioContext.
    audioEngine.armAutoResume();
    audioEngine.onEnded = (id: number) => {
      if (globalWorker) {
        globalWorker.postMessage({ type: "audio_ended", id });
      }
    };
    audioEngine.onStatusChange = (id: number, status: "started" | "error", error?: string) => {
      if (globalWorker) {
        if (status === "started") {
          globalWorker.postMessage({ type: "audio_started", id });
        } else if (status === "error") {
          globalWorker.postMessage({ type: "audio_error", id, error: error || "Unknown error" });
        }
      }
    };
    audioEngine.onPosition = (id, positionFrames, remainingPasses, generation) => {
      if (globalWorker) {
        globalWorker.postMessage({ type: "audio_position", id, positionFrames, remainingPasses, generation });
      }
    };

    const resize = () => {
      const devicePixelRatio = window.devicePixelRatio || 1;
      // Measure the CONTAINER, never the canvas itself. The canvas is laid out
      // `width/height: auto` (App.module.css), so its used CSS size IS its backing
      // buffer's size: sizing the buffer from `canvas.clientWidth` feeds the element's
      // own output back into its input and the pair collapses — observed settling at
      // 300x225 for a 640x480 guest. The container's box is decided by the layout and
      // owes nothing to the buffer, so it is the only stable input.
      const box = canvas.parentElement ?? canvas;
      const guest = guestResolutionRef.current;
      const aspect = guest.height > 0 ? guest.width / guest.height : 4 / 3;
      const availW = Math.max(1, box.clientWidth);
      const availH = Math.max(1, box.clientHeight);
      // Fit the guest's aspect inside the container, exactly as the CSS aspect-ratio
      // box does, so the buffer matches what is actually painted — a mismatch would
      // resample the frame a second time.
      const fitW = Math.min(availW, availH * aspect);
      const fitH = Math.min(availH, availW / aspect);
      const renderWidth = Math.max(1, Math.floor(fitW * devicePixelRatio));
      const renderHeight = Math.max(1, Math.floor(fitH * devicePixelRatio));
      childSurface.fit(renderWidth / devicePixelRatio, renderHeight / devicePixelRatio);

      // Update ref for event calculations (cannot set canvas.width/height anymore)
      resolutionRef.current = { width: renderWidth, height: renderHeight };
      captureRects();
      setCanvasRenderSize((prev) =>
        prev.width === renderWidth && prev.height === renderHeight ? prev : { width: renderWidth, height: renderHeight });

      // The canvas BACKING BUFFER always follows the display area, not the guest's
      // logical resolution — pointer mapping (guestPerCss / syncPointerBounds / the
      // pointer-event handlers below) is the ONLY thing addressed in guest space, and it
      // reads guestResolutionRef directly. Conflating the two used to pin the backing
      // buffer to the guest's resolution whenever "guest" pointer mode was selected,
      // which made quality.internalScale's "Auto" fit a canvas that was already
      // guest-sized — an unconditional no-op regardless of the setting.
      worker.postMessage({ type: "resize", width: renderWidth, height: renderHeight });
    };

    // 3. Setup Worker Message Handling
    worker.onmessage = (event: MessageEvent) => {
      if (event.data?.type === "room_comms_update") {
        roomComms.receive(event.data.update);
        return;
      }
      if (event.data?.type === "network_state") {
        consentHandlersRef.current.handleNetworkState(event.data.status as NetworkStatus);
        return;
      }
      if (event.data?.type === "network_consent_request") {
        const target = worker instanceof SessionWorker ? worker.replyTarget(event) : event.target as Worker;
        consentHandlersRef.current.handleConsentRequest(Number(event.data.id) || 0, event.data as NetworkReason, target);
        return;
      }
      if (event.data?.type === "network_consent_notice") {
        consentHandlersRef.current.handleConsentNotice();
        return;
      }
      if (event.data?.type === 'child_session') {
        audioEngine?.stopAll();
        setExitInfo(null); exitInfoRef.current = null;
        const { width, height } = resolutionRef.current;
        const surface = childSurface.create(width, height);
        worker.postMessage({ type: 'child_surface', canvas: surface, inputBuffer }, [surface]);
        return;
      }
      if (event.data?.type === 'child_session_reset') {
        childSurface.clear();
        // Only the parent of a child that has ended can still ask for something.
        setFileDialogs(queue => event.data.freshLaunch || !(worker instanceof SessionWorker) ? []
          : queue.filter(dialog => dialog.worker === worker.replyTarget(event)));
        if (event.data.freshLaunch) {
          for (const closed of guestBoxesRef.current.values()) closed();
          guestBoxesRef.current.clear();
          consentHandlersRef.current.handleFreshLaunch();
          setLoadingProgress(prev => prev?.peAot ? { ...prev, peAot: undefined } : prev);
        }
        if (event.data.resumeParent) {
          audioEngine?.stopAll();
          setExitInfo(null); exitInfoRef.current = null;
        }
        return;
      }
      if (event.data?.type === 'guest_pause_state') {
        // The guest was paused/resumed from inside the worker (harness, fault, park) or by our
        // own button echoing back. The guest's real state drives both the indicator and audio.
        const paused = event.data.paused === true;
        setIsPaused(paused);
        void audioPauseSync?.set(paused);
        return;
      }
      //console.log('BottleShip: Worker message received:', event.data?.type);
      
      // Forward logs to server (if enabled)
      if (event.data?.type === "log_stream_entry") {
        // Legacy single-entry format (backward compatibility)
        const entry = event.data.entry;
        if (entry) {
          sendLogToServer({
            timestamp: entry.timestamp || Date.now(),
            category: entry.category || "UNKNOWN",
            level: entry.level ?? 2,
            message: entry.message || "",
          });
        }
      } else if (event.data?.type === "log_stream_batch") {
        // New batch format - process all entries
        const entries = event.data.entries;
        if (Array.isArray(entries)) {
          for (const entry of entries) {
            sendLogToServer({
              timestamp: entry.timestamp || Date.now(),
              category: entry.category || "UNKNOWN",
              level: entry.level ?? 2,
              message: entry.message || "",
            });
          }
        }
      } else if (event.data?.type === "seh_runtime_dump") {
        const payload = event.data?.payload;
        const fileStem = typeof payload?.fileStem === "string" ? payload.fileStem : "";
        const manifest = payload?.manifest;
        const bytes = payload?.bytes as ArrayBuffer | undefined;
        if (fileStem && manifest && bytes instanceof ArrayBuffer) {
          const base = `seh-dumps/${fileStem}`;
          const manifestOk = writeDebugFile(`${base}.json`, JSON.stringify(manifest, null, 2));
          const dumpOk = writeDebugFileBase64(`${base}.bin`, bytesToBase64(new Uint8Array(bytes)));
          if (manifestOk && dumpOk) {
            console.log(`BottleShip: SEH runtime dump saved -> ${logArtifactPath(base)}.{json,bin}`);
          } else {
            console.warn(`BottleShip: SEH runtime dump not persisted (log server disconnected?) -> ${base}`);
          }
        }
      } else if (event.data?.type === "debug_png_dump") {
        // Worker-side bitmap dump for visual debugging: base64 PNG -> logs/[<session>/]debug/<name>.png
        const name = typeof event.data?.name === "string" ? event.data.name : "dump";
        const base64 = typeof event.data?.base64 === "string" ? event.data.base64 : "";
        if (base64) {
          const rel = `debug/${name}.png`;
          const ok = writeDebugFileBase64(rel, base64);
          console.log(`BottleShip: debug PNG ${ok ? "saved" : "NOT saved (log server?)"} -> ${logArtifactPath(rel)}`);
        }
      }

      if (event.data?.type === "ready") {
        setWorkerStatus("ready");
        // Log streaming to server is manual - use DebugLogViewer "Start Streaming" button
      }
      if (event.data?.type === "cpu_backend_ready") {
        setEngine(event.data.backend === "v86" ? "v86" : event.data.wwtMode);
      }
      if (event.data?.type === "fpu_strict_state") {
        // Worker reports the effective FPU mode (manifest fpuStrict / persisted dbg toggle /
        // live button) so the toolbar reflects reality instead of its default.
        setFpuStrictEnabled(!!event.data.strict);
      }
      if (event.data?.type === "error") {
        userImportPendingRef.current = false;
        setWorkerStatus("error");
        setErrorMessage(event.data.message ?? "Worker error");
        setRefusedLayers((event.data.withoutLayers as RefusedLayers | null | undefined) ?? null);
        // Tear down the launch overlay so the error surfaces instead of a stuck "booting".
        setLoadingProgress(null);
        setIsLoadingApp(false);
      }
      if (event.data?.type === "process_exit") {
        // The guest process called ExitProcess (or crashed → SEH → ExitProcess).
        // The emulator has torn down all threads; reflect a clean exit instead of
        // leaving the last (now stale) frame on screen.
        const info: GuestExitInfo = {
          code: typeof event.data.exitCode === "number" ? event.data.exitCode : 0,
          crashed: !!event.data.crashed,
          fault: event.data.fault ?? undefined,
          unsavedFiles: Array.isArray(event.data.unsavedFiles) ? event.data.unsavedFiles : undefined,
          nextWithOneProcessor: event.data.nextWithOneProcessor === true,
        };
        exitInfoRef.current = info;
        setExitInfo(info);
        // The worker is gone but the worklet keeps rendering whatever ring/legacy
        // sources were still PLAYING — a looping/circular buffer drones the stale
        // ring forever. Silence everything on guest exit.
        audioEngine?.stopAll();
        setLoadingProgress(null);
        setIsLoadingApp(false);
      }
      if (event.data?.type === "reexec") {
        // A guest launcher relaunched its own image (worker: requestSelfReExec). We restart
        // it the only way that is genuinely a fresh process — reload the page — and hand the
        // new worker the launcher's command line before it loads the bundle. sessionStorage,
        // not localStorage: a pending restart belongs to THIS tab and must not leak into a
        // parallel agent's tab, and it must not survive the tab being closed.
        try {
          sessionStorage.setItem(REEXEC_KEY, JSON.stringify({
            args: String(event.data.args ?? ""),
            url: typeof event.data.url === "string" ? event.data.url : null,
            layers: event.data.layers,
            // Set when the launcher started a DIFFERENT image from the same bundle: the
            // new worker boots that entry point instead of the manifest's.
            image: typeof event.data.image === "string" ? event.data.image : null,
            // What the launcher wrote into the child while it was suspended (decrypted
            // code, for the encrypt-on-disk launchers). Without it the restart runs the
            // untouched, still-encrypted image.
            patches: Array.isArray(event.data.patches) ? event.data.patches : null,
            // Named kernel objects the launcher holds open. It keeps running on real
            // Windows while the game boots, so the game must still see them.
            inherited: Array.isArray(event.data.inherited) ? event.data.inherited : null,
          }));
          window.location.reload();
        } catch (e) {
          console.error("[bs] re-exec restart failed:", e);
        }
        return;
      }
      if (event.data?.type === "bundle_meta") {
        if (userImportPendingRef.current) {
          setHasImportedBundle(true);
          userImportPendingRef.current = false;
        }
        const name = typeof event.data.name === "string" ? event.data.name.trim() : "";
        if (name) setBundleDisplayName(name);
        setGameId(typeof event.data.gameId === "string" ? event.data.gameId : null);
        setManifestTouch((event.data.touch as ManifestTouch | null) ?? null);
        setLayerNotes([]);
        setLayerHint(false);
      }
      if (event.data?.type === "layer_notes") {
        setLayerNotes(event.data.notes as string[]);
        setLayerHint(true);
      }
      if (event.data?.type === "pe_aot_progress") {
        if (exitInfoRef.current) return;
        const progress = event.data as PeAotProgress;
        setLoadingProgress(prev => {
          if (!prev || prev.fadingOut) return prev;
          const peAot = updatePeAotLoadingStatus(prev.peAot, progress);
          // The last file progress message may still say "100%". Once PE loading
          // begins, don't restore that stale bar on cache hit, timeout or skip.
          if (progress.phase === "lookup" && prev.phase !== "booting") return { phase: "starting", peAot };
          return { ...prev, peAot };
        });
        return;
      }
      if (event.data?.type === "loading_progress") {
        const { phase, percent, label } = event.data;
        // Progress belonging to a load that already died is stale — a fresh load clears
        // exitInfo at its own start, so anything arriving while one is set is the corpse
        // of the previous one talking.
        if (exitInfoRef.current) return;
        if (phase === "done") {
          // PE is loaded but the guest hasn't drawn yet. DON'T hide the overlay here —
          // switch it to an indeterminate "booting" state and keep it up until the worker
          // signals `first_present` (the real first flip). Hiding now exposes a black canvas
          // through CRT/DirectX/asset init.
          setIsLoadingApp(false);
          setLoadingProgress(prev => ({ phase: "booting", percent: 0, indeterminate: true, peAot: prev?.peAot }));
          // Present mode resets with the presenter on each load — re-apply the saved preference.
          if (presentModeRef.current !== "off") {
            globalWorker?.postMessage({ type: "set_present_mode", mode: presentModeRef.current });
          }
          // Quality is a global user pref; the worker layers per-game manifest.quality on top at
          // load, so re-send the saved global pref after each load (like present mode).
          globalWorker?.postMessage({ type: "set_quality", quality: qualityRef.current });
        } else {
          setLoadingProgress(prev => ({
            phase, percent, label, indeterminate: event.data.indeterminate, peAot: prev?.peAot,
          }));
        }
      }
      if (event.data?.type === "perf_hint") {
        const { jit, reason, mips } = event.data as PerfHint;
        setPerfHint({ jit, reason, mips });
      }
      if (event.data?.type === "first_present") {
        if (takeLoadRequested()) {
          void savesRpc("savestateLastLoad").then((outcome) => {
            const notice = explainLoad(outcome as Parameters<typeof explainLoad>[0]);
            if (!notice) return;
            setSavesNotice(notice);
            setSavesOpen(true);
          }).catch((e) => console.warn("[bs] the outcome of the savestate load is unknown:", e));
        }
        // The guest composited its first real frame — crossfade the launch overlay out.
        setIsLoadingApp(false);
        setPerfHint(null);
        setLoadingProgress((prev) => (prev ? { ...prev, fadingOut: true } : null));
        if (loadingFadeTimerRef.current !== null) window.clearTimeout(loadingFadeTimerRef.current);
        loadingFadeTimerRef.current = window.setTimeout(() => {
          // Only clear if still fading — a fresh load may have replaced the overlay.
          setLoadingProgress((prev) => (prev?.fadingOut ? null : prev));
          loadingFadeTimerRef.current = null;
        }, 450);
      }
      if (event.data?.type === "install_progress") {
        // Same rule as loading_progress: progress from a load that already died must not
        // raise the launch overlay back over the exit/crash dialog.
        if (exitInfoRef.current) return;
        const { phase, doneBytes, totalBytes } = event.data;
        const doneMb = (doneBytes / 1024 / 1024).toFixed(0);
        const totalMb = totalBytes > 0 ? (totalBytes / 1024 / 1024).toFixed(0) : "?";
        const pct = totalBytes > 0 ? Math.round(doneBytes / totalBytes * 100) : 0;
        setIsLoadingApp(true);
        setLoadingProgress({
          phase: phase === "installing" ? "installing" : phase,
          percent: pct,
          label: phase === "installing" ? `${doneMb} / ${totalMb} MB` : phase,
          indeterminate: phase !== "installing" || !(totalBytes > 0),
        });
        if (phase === "starting") {
          setLoadingProgress({ phase: "starting", percent: 100, label: "", indeterminate: true });
        }
      }
      if (event.data?.type === "installer_unsupported") {
        userImportPendingRef.current = false;
        setIsLoadingApp(false);
        setLoadingProgress(null);
        setErrorMessage(event.data.message ?? "This installer format is not supported.");
      }
      if (event.data?.type === "capture_frame") {
        if (!capturePending) return;
        if (event.data?.ok) {
          const blob = new Blob([event.data.buffer], { type: "image/png" });
          capturePending.resolve(blob);
        } else {
          capturePending.reject(new Error(event.data?.error ?? "Capture failed"));
        }
        capturePending = null;
      }
      if (event.data?.type === "render_stats") {
        if (!statsPending) return;
        if (event.data?.ok) {
          statsPending.resolve(event.data?.stats ?? {});
        } else {
          statsPending.reject(new Error(event.data?.error ?? "Stats request failed"));
        }
        statsPending = null;
      }
      if (event.data?.type === "msg_timer_diag" || event.data?.type === "h3_timer_diag") {
        const label = event.data.type;
        if (event.data?.ok) {
          console.log(`BottleShip: ${label}`, event.data?.config ?? null);
        } else {
          console.warn(`BottleShip: ${label} error`, event.data?.error ?? "unknown");
        }
      }
      if (event.data?.type === "ui_gate_diag" || event.data?.type === "h3_gate_diag") {
        const label = event.data.type;
        if (event.data?.ok) {
          console.log(`BottleShip: ${label}`, event.data?.config ?? null);
        } else {
          console.warn(`BottleShip: ${label} error`, event.data?.error ?? "unknown");
        }
      }
      if (event.data?.type === "log_verbose_export") {
        if (!verboseLogPending) return;
        if (event.data?.ok) {
          verboseLogPending.resolve(String(event.data?.text ?? ""));
        } else {
          verboseLogPending.reject(new Error(event.data?.error ?? "Log export failed"));
        }
        verboseLogPending = null;
      }
      if (event.data?.type === "log_verbose_clear") {
        if (event.data?.ok) {
          console.log("BottleShip: Verbose logs cleared");
        } else {
          console.error("BottleShip: Failed to clear verbose logs:", event.data?.error);
        }
      }
      if (event.data?.type === "diag_download") {
        const content = String(event.data?.content ?? "");
        const filename = String(event.data?.filename ?? "diag.txt");
        const blob = new Blob([content], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url; a.download = filename; a.click();
        URL.revokeObjectURL(url);
      }
      if (event.data?.type === "audio_play") {
        audioEngine?.play(event.data?.payload as AudioPlayPayload);
      }
      if (event.data?.type === "audio_play_encoded") {
        audioEngine?.playEncoded(event.data?.payload as AudioPlayEncodedPayload);
      }
      if (event.data?.type === "audio_stop") {
        const id = Number(event.data?.payload?.id ?? 0);
        if (id) audioEngine?.stop(id);
      }
      if (event.data?.type === "audio_pause") {
        const id = Number(event.data?.payload?.id ?? 0);
        if (id) audioEngine?.pauseSource(id);
      }
      if (event.data?.type === "audio_resume") {
        const id = Number(event.data?.payload?.id ?? 0);
        if (id) audioEngine?.resumeSource(id);
      }
      if (event.data?.type === "audio_seek") {
        const id = Number(event.data?.payload?.id ?? 0);
        const timeMs = Number(event.data?.payload?.timeMs ?? 0);
        if (id) audioEngine?.seekSource(id, timeMs);
      }
      if (event.data?.type === "audio_update") {
        const payload = event.data?.payload as AudioUpdatePayload;
        if (payload?.id) {
          audioEngine?.update(payload);
        }
      }
      if (event.data?.type === "audio_append") {
        const payload = event.data?.payload as { id: number; data: Float32Array };
        if (payload?.id && payload?.data) {
          audioEngine?.append(payload);
        }
      }
      if (event.data?.type === "audio_replace") {
        const payload = event.data?.payload as { id: number; data: Float32Array; channels: number };
        if (payload?.id && payload?.data) {
          audioEngine?.replace(payload);
        }
      }
      if (event.data?.type === "audio_register") {
        const id = Number(event.data?.payload?.id ?? 0);
        const sab = event.data?.payload?.sab as SharedArrayBuffer | undefined;
        if (id && sab) {
          // Unlock if permitted; a late registration must not cancel an intentional pause.
          void audioEngine?.resumeIfNotPaused();
          audioEngine?.registerBuffer(id, sab, event.data.payload.origin);
        }
      }
      if (event.data?.type === "audio_unregister") {
        const id = Number(event.data?.payload?.id ?? 0);
        if (id) audioEngine?.unregisterBuffer(id);
      }
      if (event.data?.type === "audio_origin") {
        audioEngine?.setSoundOrigin(event.data.payload.id, event.data.payload.origin);
      }
      if (event.data?.type === "audio_failure") {
        audioEngine?.noteSoundFailure(event.data.payload.origin, event.data.payload.reason);
      }
      if (event.data?.type === "audio_listener_sab") {
        const sab = event.data?.payload?.sab as SharedArrayBuffer | undefined;
        if (sab) audioEngine?.registerListenerSab(sab);
      }
      if (event.data?.type === "audio_stats_sab") {
        const sab = event.data?.payload?.sab as SharedArrayBuffer | undefined;
        if (sab) audioEngine?.registerStatsSab(sab);
      }
      if (event.data?.type === "audio_master_stats_sab") {
        const sab = event.data?.payload?.sab as SharedArrayBuffer | undefined;
        if (sab) audioEngine?.registerMasterStatsSab(sab);
      }
      // video_frame and video_end are handled in the worker via WebGPU compositor (smackw32.ts → backend.composite)
      if (event.data?.type === "cursor_visibility") {
        const visible = event.data?.visible !== false;
        guestCursor.setVisible(visible);
        relativeIntent.set("cursorHidden", !visible);
        updatePointerLockIntent();
      }
      if (event.data?.type === "cursor_image") {
        // Guest installed a cursor shape: null pixels = system shape, which the renderer
        // covers with its built-in arrow.
        guestCursor.setShape(
          (event.data?.pixels as ArrayBuffer | null) ?? null,
          Number(event.data?.width) | 0,
          Number(event.data?.height) | 0,
          Number(event.data?.hotspotX) | 0,
          Number(event.data?.hotspotY) | 0,
        );
      }
      if (event.data?.type === "clip_cursor") {
        // Guest ClipCursor(rect) confines the cursor; ClipCursor(NULL) releases it. It says
        // nothing about visibility — confining a VISIBLE pointer to a window's client area
        // is its commonest use — so it feeds the same intent as ShowCursor and Pointer Lock
        // is the transport either way (the canvas draws no host pointer of its own).
        // The rect also arms the host's own confinement, which is what the guest sees while
        // the lock is not held; the worker only sends one when it actually confines.
        const clipped = event.data?.clip === true;
        const rect = clipped ? (event.data?.rect ?? null) : null;
        hostPointerTrackRef.current.setConfine(rect);
        relativeIntent.set("clipped", clipped);
        updatePointerLockIntent();
      }
      if (event.data?.type === "mouse_capture") {
        // Guest acquired/released an exclusive-mode DirectInput mouse. On real Windows this
        // implicitly captures the cursor (relative mode) with no ShowCursor/ClipCursor call,
        // so feed it into the same intent to engage/release pointer-lock.
        relativeIntent.set("captured", event.data?.capture === true);
        updatePointerLockIntent();
      }
      if (event.data?.type === "cursor_warp") {
        // Guest is warp-bursting SetCursorPos (relative-mouse emulation) — SetCursorPos can
        // only be honored under pointer lock, so treat it as a capture signal.
        relativeIntent.set("warping", event.data?.active === true);
        updatePointerLockIntent();
      }
      if (event.data?.type === "input_reset") {
        // Game switch: the worker's key/button diff baselines are back to zero, so a
        // level we are still holding would arrive in the next game as a fresh press.
        inputDevice.releaseAllSources();
        // No flush until the pad is re-asserted — see handleBlur.
        touchControlsRef.current?.releaseAll(false);
        touchDriver.reset();
        assertVirtualPad();
        inputDevice.commit({ immediate: true });
        hostPointerTrackRef.current.reset();
        relativeIntent.reset();
        if (pointerLockReleaseTimerRef.current) {
          clearTimeout(pointerLockReleaseTimerRef.current);
          pointerLockReleaseTimerRef.current = null;
        }
        updatePointerLockIntent();
      }
      if (event.data?.type === "set_cursor_pos") {
        // SetCursorPos moves the GUEST's cursor, so it applies whatever transport the host
        // happens to be using: Pointer Lock must not be observable by the guest, and gating
        // the warp on it would make a WinAPI contract depend on a host decision.
        inputDevice.warpPointer(Number(event.data.x) | 0, Number(event.data.y) | 0);
        inputDevice.commit({ immediate: true });
      }
      if (event.data?.type === "device_cursor_pos") {
        const x = event.data.x;
        deviceCursorPosRef.current = x === null || x === undefined
          ? null
          : { x: Number(x) | 0, y: Number(event.data.y) | 0 };
      }
      if (event.data?.type === "show_file_dialog") {
        const { id, text, caption } = event.data;
        const targetWorker = worker instanceof SessionWorker ? worker.replyTarget(event) : event.target as Worker;
        const choose: FileDialogRequest["choose"] = choice => targetWorker.postMessage({ type: "file_dialog_answer", id, choice });
        // Whatever button the harness presses, the dialog is cancelled.
        if (typeof (window as any).__BS__?.harness?.autoModalReply?.({ text, caption }) === "number") choose(null);
        // At once: a script that has heard of the dialog from the worker answers it next.
        else flushSync(() => setFileDialogs(queue => [...queue, { ...event.data, worker: targetWorker, choose, state: {}, directory: "", entries: [] }]));
      }
      if (event.data?.type === "file_dialog_state") {
        const { id, state } = event.data;
        const targetWorker = worker instanceof SessionWorker ? worker.replyTarget(event) : event.target as Worker;
        setFileDialogs(queue => queue.map(dialog => dialog.id === id && dialog.worker === targetWorker
          ? { ...dialog, state, directory: state.directory ?? dialog.directory, entries: state.entries ?? dialog.entries } : dialog));
      }
      if (event.data?.type === "winhelp") {
        setHelpTopics(event.data.topics);
        return;
      }
      if (event.data?.type === "message_box_shown") {
        // The box is a window of the program. Only the harness has something to do with it here.
        const { id, text, caption } = event.data;
        const targetWorker = worker instanceof SessionWorker ? worker.replyTarget(event) : event.target as Worker;
        const press = (result: number) => targetWorker.postMessage({ type: "message_box_result", id, result });
        const harness = (window as any).__BS__?.harness;
        const autoReply = harness?.autoModalReply?.({ text, caption });
        if (typeof autoReply === "number") press(autoReply);
        else if (harness?.addLiveModal) guestBoxesRef.current.set(id, harness.addLiveModal({ box: { text, caption }, dismiss: press }));
      }
      if (event.data?.type === "message_box_closed") {
        guestBoxesRef.current.get(event.data.id)?.();
        guestBoxesRef.current.delete(event.data.id);
        setMessageBox(box => box?.id === event.data.id ? null : box);
        const targetWorker = worker instanceof SessionWorker ? worker.replyTarget(event) : event.target as Worker;
        setFileDialogs(queue => queue.filter(dialog => dialog.id !== event.data.id || dialog.worker !== targetWorker));
      }
      // A 64-bit program has no dialogs of its own yet, so the page draws its message boxes.
      if (event.data?.type === "show_message_box") {
        const { id, text, caption, uType } = event.data;
        const targetWorker = worker instanceof SessionWorker ? worker.replyTarget(event) : event.target as Worker;
        const isDevMode = new URLSearchParams(window.location.search).get("game") === "dev";
        const typeMask = (Number(uType) || 0) & 0xf;
        // Harness auto-modal: consult the single resolver. If it returns a
        // button id, answer immediately and render nothing (no stale overlay); null =
        // defer to the normal dev-modal / non-dev auto-reply below.
        const autoReply = (window as any).__BS__?.harness?.autoModalReply?.({ text, caption });
        if (typeof autoReply === "number") {
          targetWorker.postMessage({ type: "message_box_result", id, result: autoReply });
        } else if (isDevMode || event.data.interactive) {
          // Non-blocking in-page dialog (replaces window.alert/confirm, which froze
          // the page main thread → broke screenshots/CDP). Result is posted back to
          // the worker when the user picks a button (see the MessageBox dialog JSX).
          setMessageBox({ id, text: text || "", caption: caption || "", typeMask, worker: targetWorker });
        } else {
          // suppressed — already logged via Logger in dialog.ts
          targetWorker.postMessage({ type: "message_box_result", id, result: 1 });
        }
      }
      if (event.data?.type === "present_rect") {
        const d = event.data;
        presentRectRef.current = {
          x: Number(d.x) || 0, y: Number(d.y) || 0,
          w: Number(d.w) || 0, h: Number(d.h) || 0,
          outW: Number(d.outW) || 0, outH: Number(d.outH) || 0,
          srcW: 0, srcH: 0,
        };
        contentRectRef.current = toContentRect(canvasRectRef.current);
        ((window as any).__BS__ ??= {}).presentRect = presentRectRef.current;
      }
      if (event.data?.type === "app_resize") {
        const width = Math.max(1, Number(event.data.width) || 1);
        const height = Math.max(1, Number(event.data.height) || 1);
        // Where that width x height sits on the guest screen; absent means its origin.
        const x = Number(event.data.x) || 0;
        const y = Number(event.data.y) || 0;
        guestResolutionRef.current = { x, y, width, height };
        guestResolutionKnownRef.current = true;
        setGuestResolution({ width, height });
        // Expose for the harness UI-overlay tool (gridShot): maps guest screen pixels —
        // the space clickAt() injects into — onto the on-screen canvas rect.
        ((window as any).__BS__ ??= {}).guestResolution = { x, y, width, height };
        if (canvas) {
          // No inline size: the canvas ATTRIBUTES already carry the guest resolution, so
          // width/height:auto resolve to it and max-*:100% fits it into the panel with
          // the aspect ratio intact. A definite inline size makes the clamp one-sided —
          // the short axis shrinks, the long one stays, and the picture stretches.
          canvas.style.width = "";
          canvas.style.height = "";
          captureRects();
          // The backing buffer follows the display area, not this guest resolution (see
          // resize()) — but the CSS aspect-ratio just changed above, so the display area
          // itself may now be a different size (e.g. a 4:3 guest mode in a fixed-height
          // panel gets narrower). Recompute unconditionally.
          resize();
          // The rect captured above is PRE-reflow: setGuestResolution() schedules a
          // React re-render that updates style.aspectRatio, and the flex-centered canvas
          // shifts position once that render + layout settles. A size-only ResizeObserver
          // does NOT fire on a position-only shift, so canvasRectRef would keep a stale
          // left/top offset → absolute mouse coords get shifted (e.g. menu at top-left
          // maps to clamped 0,0). Re-capture after layout settles (double rAF = after paint).
          requestAnimationFrame(() => requestAnimationFrame(captureRects));
        }
      }
      if (event.data?.type === "set_quality") {
        const unsupported = Array.isArray(event.data.unsupported) ? event.data.unsupported : [];
        setUnsupportedQualityKeys(new Set(unsupported));
        const support = event.data.internalScale as Partial<InternalScaleSupport> | undefined;
        if (support && typeof support === "object") {
          setInternalScaleSupport({
            implemented: !!support.implemented,
            autoIsNative: !!support.autoIsNative,
          });
        }
        const effective = event.data.quality as Partial<QualityConfig> | undefined;
        const pref = qualityRef.current as unknown as Record<string, unknown>;
        setOverriddenQualityKeys(effective
          ? new Set(Object.keys(effective).filter((k) => (effective as Record<string, unknown>)[k] !== pref[k]))
          : new Set());
      }
      if (event.data?.type === "window_title") {
        const title = String(event.data.title || "");
        document.title = title ? `${title} — BottleShip` : "BottleShip";
      }
      if (event.data?.type === "window_icon") {
        const buffer = event.data.data as ArrayBuffer | undefined;
        if (buffer && buffer.byteLength > 0) {
          const blob = new Blob([buffer], { type: "image/x-icon" });
          const url = URL.createObjectURL(blob);
          // Replace or create <link rel="icon">
          let link = document.querySelector<HTMLLinkElement>("link[rel~='icon']");
          if (!link) {
            link = document.createElement("link");
            link.rel = "icon";
            document.head.appendChild(link);
          }
          // Revoke previous blob URL to avoid memory leak
          if (link.href.startsWith("blob:")) URL.revokeObjectURL(link.href);
          link.type = "image/x-icon";
          link.href = url;
        }
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      userImportPendingRef.current = false;
      setWorkerStatus("error");
      setErrorMessage(event.message || "Worker error");
      // Same teardown as the worker's own `error` message: leave the launch overlay up
      // and the error dialog sits behind a screen that still says the game is starting.
      setLoadingProgress(null);
      setIsLoadingApp(false);
    };

    // 4. Initialize Offscreen Control (only once)
    if (!globalOffscreen) {
      const devicePixelRatio = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.floor(canvas.clientWidth * devicePixelRatio));
      const height = Math.max(1, Math.floor(canvas.clientHeight * devicePixelRatio));

      resolutionRef.current = { width, height };

      try {
        globalOffscreen = canvas.transferControlToOffscreen();
        console.log('BottleShip: Sending init to worker (new canvas)');
        worker.postMessage(
          {
            type: "init",
            canvas: globalOffscreen,
            inputBuffer,
            width,
            height
          },
          [globalOffscreen]
        );
      } catch (err) {
        console.warn('BottleShip: Failed to transfer control (maybe already transferred), signaling worker anyway');
        worker.postMessage({ type: "init" });
      }
    } else {
      console.log('BottleShip: Already have offscreen canvas, signaling worker');
      const { width, height } = resolutionRef.current;
      worker.postMessage({
        type: "init",
        inputBuffer,
        width,
        height
      });
    }


    // Initial resize to sync measurement
    resize();
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    // A pinch-pan moves the visual viewport without resizing it, and every mapped
    // coordinate is measured against the canvas rect — stale rect, wrong cursor.
    window.visualViewport?.addEventListener("scroll", resize);
    document.addEventListener("fullscreenchange", resize);
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(canvas);

    const detachTouch = panelRef.current
      ? touchDriver.attach(panelRef.current, {
          getCanvasRect: () => contentRectRef.current ?? canvas.getBoundingClientRect(),
          getPointerSpace: pointerSpace,
          getSettings: () => uiSettingsRef.current,
          hitTest: (x, y, id, phase) => touchControlsRef.current?.hitTest(x, y, id, phase) ?? false,
        })
      : () => {};

    // 5. Input Handlers
    // The canvas handlers are the MOUSE path only. Touch and pen belong to the touch
    // driver on the panel; letting both consume the same contact publishes two
    // contradictory records per event.

    const writePointer = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      // Latch back to mouse: a tablet with a Bluetooth mouse switches both ways.
      notePointerKind("mouse");
      const inputView = globalInputView;
      if (!inputView) return;

      // Opportunistic re-acquire after an ESC-exit: if the guest still wants relative mouse and
      // the user didn't deliberately release (Right Ctrl), retry on pointermove. Many browsers
      // don't treat pointermove as a valid activation gesture, so this is best-effort — the
      // reliable path is the canvas click in handlePointerDown. Guarded so a rejection is silent.
      if (
        !pointerLockedRef.current &&
        relativeIntent.get() &&
        !userReleasedLockRef.current &&
        !pointerLockCooldownRef.current &&
        document.hasFocus()
      ) {
        try { requestPointerLockSafe(canvas); } catch { /* not a valid gesture in this browser */ }
      }

      const space = pointerSpace();
      const width  = space.width;
      const height = space.height;
      inputDevice.setPointerBounds(space);
      const rect = contentRectRef.current ?? canvas.getBoundingClientRect();

      // --- Pointer Lock mode: use relative movementX/Y, skip canvas bounds check ---
      if (pointerLockedRef.current) {
        const scaleX = width  / Math.max(1, rect.width);
        const scaleY = height / Math.max(1, rect.height);
        // DirectInput reports RAW device deltas (relative axes), NOT canvas-scaled;
        // the virtual cursor stays scaled (CSS→guest). Same delta, two consumers.
        inputDevice.addPointerRelative(
          event.movementX * scaleX, event.movementY * scaleY,
          event.movementX, event.movementY,
        );
        inputDevice.setButtonsMask(event.buttons, "hw-mouse");
        inputDevice.commit();
        recordSample(inputView, 0, 0, event.movementX, event.movementY);
        // Relative motion cannot establish an absolute host baseline.
        hostPointerTrackRef.current.lose();
        return;
      }

      // --- Normal absolute mode ---
      // When pointer is captured (button held), process events even outside canvas
      const hasCaptured = canvas.hasPointerCapture(event.pointerId);
      const insideCanvas = event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      if (!insideCanvas && !hasCaptured) {
        hostPointerTrackRef.current.lose();
        if (isCanvasHoveredRef.current) {
          handlePointerLeave(event);
        }
        return;
      }

      // Coordinate scaling: mouse events are in client/CSS pixels
      // We map them to the virtual resolution [0..width/height]
      const scaleX = width / rect.width;
      const scaleY = height / rect.height;
      const guest = clientToGuestPoint(rect, event.clientX, event.clientY, space);
      // SetCursorPos moved the guest's pointer and the physical one did not follow, so
      // the host position is stale by that warp — apply what it MOVED (see
      // HostPointerTrack). Identical to publishing `guest` while nothing has warped.
      const target = hostPointerTrackRef.current.next(guest, inputDevice.getCursor(), space);
      inputDevice.setPointerAbsolute(target.x, target.y);
      inputDevice.setButtonsMask(event.buttons, "hw-mouse");
      const dinputDX = Math.round(event.movementX * scaleX);
      const dinputDY = Math.round(event.movementY * scaleY);
      Atomics.add(inputView, INPUT_INDEX.dinputDX, dinputDX);
      Atomics.add(inputView, INPUT_INDEX.dinputDY, dinputDY);
      inputDevice.commit();
      recordSample(inputView, 0, 0, dinputDX, dinputDY);
    };

    const handlePointerEnter = (event?: PointerEvent) => {
      if (event && event.pointerType !== "mouse") return;
      isCanvasHoveredRef.current = true;
      inputDevice.setMouseInside(true, "hw-mouse");
      inputDevice.commit();
      // Publish the entry position before showing the pointer, or the first frame draws
      // it at wherever the cursor was when it last left.
      if (event) writePointer(event);
      // pointerenter does not bubble to the panel, so hit-test here too: entering the
      // picture directly from the page chrome must light the pointer up immediately.
      if (event) updatePointerOverCanvas(event); else syncCursorPresence();
    };

    const handlePointerLeave = (event?: PointerEvent) => {
      if (event && event.pointerType !== "mouse") return;
      if (!isCanvasHoveredRef.current) return;
      // Don't leave if pointer is captured (button held down while moving outside)
      if (event && canvas.hasPointerCapture(event.pointerId)) return;

      isCanvasHoveredRef.current = false;
      hostPointerTrackRef.current.lose();
      syncCursorPresence();
      const inputView = globalInputView;
      if (!inputView) return;

      // Always signal mouse-outside so InputManager can fire WM_MOUSELEAVE, and drop
      // the buttons with it — a press that ends off-canvas has no up event to release it.
      inputDevice.setMouseInside(false, "hw-mouse");
      inputDevice.setButtonsMask(0, "hw-mouse");
      inputDevice.commit();
      recordSample(inputView);
    };

    const handleKey = (event: KeyboardEvent, state: number) => {
      const inputView = globalInputView;
      if (!inputView) return;

      // A press that started in a host text overlay is the overlay's, and so is its
      // release — a lone key-up must not reach the guest (Esc closing a note would
      // otherwise read as a menu key). A key already held in the game still releases.
      if (state === 1 ? isHostKeyTarget(event.target) : hostOwnedKeys.has(event.code)) {
        if (state === 1) hostOwnedKeys.add(event.code); else hostOwnedKeys.delete(event.code);
        return;
      }

      // F11 = host fullscreen (Element Fullscreen API on the canvas panel). Not forwarded
      // to the guest — browsers reserve F11 for chrome fullscreen, and our hint advertises it.
      if (event.code === "F11") {
        event.preventDefault();
        event.stopPropagation();
        if (state === 1) toggleFullscreenRef.current();
        return;
      }

      // Right Ctrl = deliberate host-release key for pointer lock. When locked, release and
      // suppress auto re-acquire (handlePointerLockChange / updatePointerLockIntent) until the
      // next explicit canvas click. Consumed as a host key (not forwarded to the guest) so it
      // can't be confused with an in-game RControl bind while it's the escape hatch.
      // (ESC is left untouched — the browser force-exits lock on ESC and it must still reach
      // the guest as the menu key.)
      if (event.code === "ControlRight" && state === 1) {
        if (pointerLockedRef.current || document.pointerLockElement) {
          userReleasedLockRef.current = true;
          pointerLockCooldownRef.current = true;
          document.exitPointerLock();
          setTimeout(() => { pointerLockCooldownRef.current = false; }, POINTER_LOCK_EXIT_COOLDOWN_MS);
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }

      // Pointer-locked: swallow browser chrome handling (Tab focus cycle, Alt menus, …)
      // so keys like Max Payne's painkiller Tab reach the guest. Capture-phase listeners
      // (below) run before focus navigation. ESC stays un-preventDefault'd so the UA can
      // exit lock; we still forward it to the guest as the menu key.
      if (pointerLockedRef.current || document.pointerLockElement === canvas) {
        if (event.code !== "Escape") {
          event.preventDefault();
          event.stopPropagation();
        }
      } else if (gameRunningRef.current && (event.target === canvas || event.target === document.body)
        && gameTakesKeyDefault(event)) {
        event.preventDefault();
      }

      if (!isPausedRef.current && state === 1) {
        void audioEngine?.resumeIfNotPaused();
      }

      const vk = hardwareKeyVk(event.code, event.keyCode, physicalKeysRef.current);
      inputDevice.setKey(vk, state === 1, "hw-key", state === 1 ? hardwareKeyText(event) : undefined);
      inputDevice.commit();
      recordSample(inputView, vk, state);
    };


    /** Codes whose key-down went to a host overlay (see isHostKeyTarget). */
    const hostOwnedKeys = new Set<string>();
    const handleKeyDown = (event: KeyboardEvent) => handleKey(event, 1);
    const handleKeyUp = (event: KeyboardEvent) => handleKey(event, 0);

    const handlePointerDown = (event: PointerEvent) => {
      notePointerKind(kindOfPointerType(event.pointerType));
      if (event.pointerType !== "mouse") return;
      // Capture pointer to receive events even when cursor leaves canvas.
      // Guarded: throws InvalidStateError if the pointer was released before
      // this handler ran (fast tap, synthetic events, etc.) — safe to ignore.
      try { canvas.setPointerCapture(event.pointerId); } catch { }
      // A deliberate click on the canvas is the re-engage gesture: clear the Right-Ctrl
      // host-release suppression so lock can be re-acquired.
      userReleasedLockRef.current = false;
      // Arm before requesting: this click may land inside the browser's post-exit refusal
      // window (Right Ctrl / ESC release), where the request is silently rejected. Armed,
      // the next gesture retries instead of the click being lost.
      armPointerLockGesture();
      // If cursor is hidden by guest, request pointer lock (user click = valid gesture)
      if (relativeIntent.get() && !pointerLockedRef.current) {
        requestPointerLockSafe(canvas);
        // Still forward this click — before pointer lock is acquired, absolute coords
        // are still valid (pointermove has been syncing them). Without forwarding,
        // button state never reaches the SAB and the game never sees WM_LBUTTONDOWN.
        // Games like HoMM3 call ShowCursor(FALSE) to draw a custom cursor but still
        // rely on WndProc mouse messages for click handling.
      }
      if (!isPausedRef.current) {
        void audioEngine?.resumeIfNotPaused();
      }
      writePointer(event);
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      // Release capture (usually automatic, but be explicit)
      if (canvas.hasPointerCapture(event.pointerId)) {
        canvas.releasePointerCapture(event.pointerId);
      }
      writePointer(event);
    };

    const handleContextMenu = (event: Event) => {
      event.preventDefault();
    };

    canvas.addEventListener("pointermove", writePointer);
    canvas.addEventListener("pointerdown", handlePointerDown);
    canvas.addEventListener("pointerup", handlePointerUp);
    canvas.addEventListener("pointerenter", handlePointerEnter);
    canvas.addEventListener("pointerleave", handlePointerLeave);
    canvas.addEventListener("contextmenu", handleContextMenu);

    const panel = panelRef.current;
    /** Is this client point on the guest screen? */
    const updatePointerOverCanvas = (event: PointerEvent | null) => {
      let over = false;
      if (event) {
        const rect = liveCanvasRect();
        over = !!rect && rect.width > 0 && rect.height > 0
          && event.clientX >= rect.left && event.clientX < rect.right
          && event.clientY >= rect.top && event.clientY < rect.bottom;
      }
      if (isPointerOverCanvasRef.current === over) return;
      isPointerOverCanvasRef.current = over;
      syncCursorPresence();
    };
    // On the PANEL, so a move across the letterbox is seen even though the canvas — which
    // is what we are hit-testing against — receives nothing out there.
    // Touch counts too: a contact IS the pointer, and it is the only thing that puts a
    // pointer on the picture on a device with no mouse — without it the guest's cursor is
    // never drawn there and the fingertip offset has nothing to offset.
    const handlePanelPointer = (event: PointerEvent) => {
      updatePointerOverCanvas(event);
    };
    const handlePanelLeave = (event: PointerEvent) => {
      // Touch leaves on every lift, and the guest's cursor stays where the finger put it;
      // only a real hovering pointer can be somewhere else.
      if (event.pointerType !== "mouse") return;
      updatePointerOverCanvas(null);
    };
    panel?.addEventListener("pointerdown", handlePanelPointer);
    panel?.addEventListener("pointermove", handlePanelPointer);
    panel?.addEventListener("pointerleave", handlePanelLeave);
    
    const handleWheel = (event: WheelEvent) => {
      const rect = contentRectRef.current ?? canvas.getBoundingClientRect();
      const inputView = globalInputView;
      if (!inputView) return;

      // Under Pointer Lock clientX/Y are frozen where the lock was taken: no hit test and
      // no position from them (see wheelPointerTarget).
      const locked = pointerLockedRef.current;
      const insideCanvas = event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      if (!locked && !insideCanvas) return;

      const space = pointerSpace();
      inputDevice.setPointerBounds(space);
      // Same host pointer as writePointer's, so the same track: a wheel notch must not
      // republish a stale absolute position over a pointer the guest has warped.
      const wheelTarget = wheelPointerTarget(
        locked, hostPointerTrackRef.current,
        clientToGuestPoint(rect, event.clientX, event.clientY, space),
        inputDevice.getCursor(), space,
      );
      if (wheelTarget) inputDevice.setPointerAbsolute(wheelTarget.x, wheelTarget.y);
      // Normalize deltaY to CSS pixel equivalent regardless of deltaMode:
      //   DOM_DELTA_PIXEL (0): use as-is (~100px per notch → InputManager * 1.2 ≈ 120 WHEEL_DELTA)
      //   DOM_DELTA_LINE  (1): ~33px per line; 3 lines/notch → 99px → * 1.2 ≈ 120
      //   DOM_DELTA_PAGE  (2): ~500px per page → * 1.2 = 600 = 5 notches (sensible for page-scroll)
      let pixelDelta: number;
      switch (event.deltaMode) {
        case 1: pixelDelta = event.deltaY * 33;  break; // DOM_DELTA_LINE
        case 2: pixelDelta = event.deltaY * 500; break; // DOM_DELTA_PAGE
        default: pixelDelta = event.deltaY;              // DOM_DELTA_PIXEL
      }
      inputDevice.addWheel(pixelDelta);
      inputDevice.commit({ immediate: true });
      recordSample(inputView);

      // Prevent default scrolling behavior when over canvas
      event.preventDefault();
    };
    
    canvas.addEventListener("wheel", handleWheel, { passive: false });
    // Capture phase: Tab focus-navigation runs before bubble, so we must see keys while
    // pointer-locked before the browser moves focus off the canvas.
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);

    // Pointer lock change: update locked state and seed virtual cursor from current position.
    // The click that engages pointer lock already wrote correct absolute coordinates to the
    // SAB (handlePointerDown calls writePointer before lock is acquired). Seeding virtualMouse
    // from those coordinates keeps the game cursor where the user clicked — matching real
    // Windows behavior where ShowCursor(FALSE) doesn't move the cursor. Seeding at screen
    // center would make LBUTTONUP jump to (width/2, height/2) mid-click (drag mismatch).
    const handlePointerLockChange = () => {
      const wasLocked = pointerLockedRef.current;
      pointerLockedRef.current = document.pointerLockElement === canvas;
      syncCursorPresence();
      if (pointerLockedRef.current && !relativeIntent.get()) {
        // The request was still pending when the guest dropped its claim (it hid the
        // pointer for a moment around the click that asked), so nothing has released a
        // lock that only now arrives. Without this it stays for good: the guest shows an
        // absolute pointer and the player is steering it by motion.
        updatePointerLockIntent();
      } else if (pointerLockedRef.current) {
        disarmPointerLockGesture();
        // The device already holds the last absolute position, which is exactly the
        // seed we want; nothing to publish because the position has not changed.
      } else {
        // Lock was lost (commonly ESC, which is also Unreal's menu key — the browser
        // force-exits lock on ESC). The next absolute-mode sample must resume from the
        // guest's own cursor, not re-seat at the physical pointer's position — see
        // HostPointerTrack.resumeFromLock.
        if (wasLocked) hostPointerTrackRef.current.resumeFromLock();
        // If the guest still wants relative mouse and the user did NOT deliberately
        // release via Right Ctrl, arm a re-acquire. handlePointerDown re-requests on the
        // next click (the reliable gesture); we also opportunistically attempt on the
        // next pointermove via writePointer.
        if (relativeIntent.get() && !userReleasedLockRef.current) {
          // A browser-initiated exit rejects re-acquire for over a second, so the retry
          // cannot be a one-shot: arm the gesture listener as well, so the next trusted
          // pointerdown ANYWHERE re-engages rather than only a click that happens to land
          // on the canvas. ESC is a menu key in most of these titles, so this path runs
          // every time the player opens and closes the menu.
          pointerLockCooldownRef.current = true;
          setTimeout(() => { pointerLockCooldownRef.current = false; }, POINTER_LOCK_EXIT_COOLDOWN_MS);
          armPointerLockGesture();
        }
      }
    };
    document.addEventListener("pointerlockchange", handlePointerLockChange);
    const unlockAudio = () => {
      if (!isPausedRef.current) {
        void audioEngine?.resumeIfNotPaused();
      }
    };
    window.addEventListener("pointerdown", unlockAudio, { passive: true });

    // Nothing any producer holds may survive focus loss — a key or button still down
    // when the tab goes away has no release event coming.
    const handleBlur = () => {
      inputDevice.releaseAllSources();
      // Do NOT let the presser publish here: its own immediate commit would ship the
      // frame where the pad is released but not yet re-asserted, which reads as a
      // controller unplug on every tab hide.
      touchControlsRef.current?.releaseAll(false);
      // The gesture state machine has to forget the contact too — zeroing the source
      // level while the recognizer still believes its button is down leaves an edge
      // emitter with nothing to emit, and the drag stays dead until the finger lifts.
      touchDriver.reset();
      // Losing focus releases what was held; it does not unplug the controller.
      assertVirtualPad();
      inputDevice.commit({ immediate: true });
    };
    const handleVisibilityChange = () => {
      if (document.hidden) handleBlur();
      globalWorker?.postMessage({ type: "page_visibility", hidden: document.hidden });
    };
    const handlePageHide = () => {
      globalWorker?.postMessage({ type: "page_visibility", hidden: true });
    };
    const handlePageShow = () => {
      globalWorker?.postMessage({ type: "page_visibility", hidden: document.hidden });
    };

    window.addEventListener("blur", handleBlur);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);

    // Gamepad polling + input-status overlay live in their own focused effect
    // (see the "Gamepad polling" effect below) so they don't share this effect's
    // teardown churn. Self-contained: only globalInputView + setInputStatus.

    // Automation Hook
    // Automation: HLE must be enabled before PE load (galaxy.dll hooks).
    (window as any).enableHleAndLoad = async (path: string, logOnly = false, galaxyHleMixer = true) => {
      if (!globalWorker) { console.error("BottleShip: Worker not initialized"); return; }
      console.log(`BottleShip: enableHleAndLoad logOnly=${logOnly} mixer=${galaxyHleMixer} → ${path}`);
      rotateLogFile(bundleLogName(path) + "-hle");
      setIsLoadingApp(true);
      setErrorMessage(null);
      setExitInfo(null); // Fresh load supersedes a prior exit/crash overlay
      exitInfoRef.current = null;
      setBundleDisplayName(null);
      canvasRef.current?.focus();
      const lower = path.toLowerCase();
      if (lower.endsWith(".wgb")) {
        setLoadingProgress({ phase: "loading", percent: 0, label: "" });
        globalWorker.postMessage({ type: "load_bundle", url: path, galaxyHle: true, hleLogOnly: logOnly, galaxyHleMixer: galaxyHleMixer });
        return;
      }
      // Non-WGB: enable then fall through to fetch path.
      globalWorker.postMessage({ type: "hle_enable", logOnly });
      await new Promise((r) => setTimeout(r, 50));
      return (window as any).loadApp(path);
    };

    // opts.preload: download the whole bundle to OPFS before starting instead of
    // streaming it on demand (catalog entry `preload`) — see the worker's URL path.
    (window as any).loadApp = async (path: string, opts?: { preload?: boolean; args?: string; layers?: string[]; io?: import("@bottleship/formats/wgb/io-profile").WgbIoPolicy }) => {
      console.log(`BottleShip: Loading App from ${path}`);
      launchedUrlRef.current = path;
      rotateLogFile(bundleLogName(path));
      ensurePersistentStorageRequested();
      setIsLoadingApp(true);
      setErrorMessage(null); // Clear any previous errors
      setExitInfo(null); // Fresh load supersedes a prior exit/crash overlay
      exitInfoRef.current = null;
      setBundleDisplayName(null);
      document.title = "BottleShip";
      // Drop the previous PE's favicon until the next window_icon arrives.
      const iconLink = document.querySelector<HTMLLinkElement>("link[rel~='icon']");
      if (iconLink) {
        if (iconLink.href.startsWith("blob:")) URL.revokeObjectURL(iconLink.href);
        iconLink.removeAttribute("href");
      }
      audioEngine?.stopAll(); // Silence stale ring buffers from the previous game
      if (!globalWorker) {
        console.error("BottleShip: Worker not initialized");
        setIsLoadingApp(false);
        return;
      }
      canvasRef.current?.focus();
      const lower = path.toLowerCase();
      if (lower.endsWith(".wgb")) {
        setLoadingProgress({ phase: "loading", percent: 0, label: "" });
        globalWorker.postMessage({ type: "load_bundle", url: path, preload: opts?.preload === true, io: opts?.io, args: opts?.args,
          layers: opts?.layers ?? layersFromLocation() });
        return;
      }
      try {
        const resp = await fetch(path);
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
        }
        const buf = await resp.arrayBuffer();
        globalWorker.postMessage({
          type: "load_pe",
          data: new Uint8Array(buf)
        });
        setIsLoadingApp(false);
      } catch (e) {
        const errorMessage = `Failed to load app from ${path}: ${e instanceof Error ? e.message : String(e)}`;
        console.error("BottleShip:", errorMessage);
        setErrorMessage(errorMessage);
        setIsLoadingApp(false);
        setLoadingProgress(null);
      }
    };

    // A self re-exec from a loadApp(url) session (dev / harness / "?game=dev"): the reload
    // lands on a page that boots no game by itself, so replay the URL now that loadApp
    // exists. The worker already holds the launcher's command line (set_boot_args above);
    // a registered `?game=<id>` boot needs nothing here — its normal path picks the args up.
    if (reExecBundle) {
      const { url, layers } = reExecBundle;
      reExecBundle = null;
      void (window as any).loadApp(url, { layers });
    } else {
      // The dev bundle browser launches through a reload (see handleLaunchBundle): a fresh
      // page is the only teardown that is genuinely complete, so back-to-back regression
      // runs can't inherit the previous game's worker state.
      try {
        const pending = sessionStorage.getItem(PENDING_BUNDLE_KEY);
        if (pending) {
          sessionStorage.removeItem(PENDING_BUNDLE_KEY);
          void (window as any).loadApp(pending);
        }
      } catch { /* no pending bundle */ }
    }

    const applyInputSample = (sample: InputSample) => {
      if (!globalInputView) return;
      inputDevice.setPointerAbsolute(sample.mouseX, sample.mouseY);
      // The absolute position is authoritative on replay, so feed the device deltas
      // through the RAW channel only — a relative-mouse title reads nothing else.
      if (sample.dinputDX || sample.dinputDY) {
        inputDevice.addPointerRelative(0, 0, sample.dinputDX ?? 0, sample.dinputDY ?? 0);
      }
      inputDevice.setButtonsMask(sample.buttons, "replay");
      if (sample.keyCode) inputDevice.setKey(sample.keyCode, sample.keyState === 1, "replay");
      inputDevice.publishPad({
        connected: sample.gamepadConnected === 1,
        buttons: sample.gamepadButtons,
        axes: [sample.gamepadAxis0, sample.gamepadAxis1, sample.gamepadAxis2, sample.gamepadAxis3],
      }, "replay");
      if (sample.mouseWheel) inputDevice.addWheel(sample.mouseWheel);
      inputDevice.commit({ immediate: true });
    };

    (window as any).startRecording = () => {
      recordedInputs = [];
      recordStart = performance.now();
      isRecording = true;
      console.log("BottleShip: Recording started");
    };

    (window as any).stopRecording = () => {
      isRecording = false;
      console.log(`BottleShip: Recording stopped (${recordedInputs.length} samples)`);
      return recordedInputs.slice();
    };

    (window as any).playRecording = (recording: InputSample[], options?: { deterministic?: boolean }) => {
      if (!globalWorker) {
        console.error("BottleShip: Worker not initialized");
        return;
      }
      if (!recording || recording.length === 0) {
        console.warn("BottleShip: No recording provided");
        return;
      }

      const deterministic = options?.deterministic ?? true;
      const sorted = [...recording].sort((a, b) => a.t - b.t);
      const baseTime = sorted[0]?.t ?? 0;
      let index = 0;
      let timeoutId: number | null = null;

      const finishReplay = () => {
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        if (deterministic) {
          globalWorker?.postMessage({ type: "time_mode", mode: "realtime" });
          globalWorker?.postMessage({ type: "replay_mode", enabled: false });
        }
      };

      const scheduleNext = () => {
        if (index >= sorted.length) {
          finishReplay();
          return;
        }

        const sample = sorted[index];
        const relativeTime = Math.max(0, sample.t - baseTime);
        if (deterministic) {
          globalWorker?.postMessage({ type: "time_set", nowMs: relativeTime });
        }
        applyInputSample(sample);
        index++;

        if (index >= sorted.length) {
          finishReplay();
          return;
        }

        const delay = Math.max(0, sorted[index].t - sample.t);
        timeoutId = window.setTimeout(scheduleNext, delay);
      };

      if (deterministic) {
        globalWorker.postMessage({ type: "time_mode", mode: "manual", nowMs: 0, unixMs: Date.now() });
        globalWorker.postMessage({ type: "replay_mode", enabled: true });
      }

      scheduleNext();
    };

    (window as any).captureFrame = async () => {
      if (!globalWorker) {
        console.error("BottleShip: Worker not initialized");
        return;
      }
      if (capturePending) {
        console.warn("BottleShip: Capture already in progress");
        return;
      }
      const capturePromise = new Promise<Blob>((resolve, reject) => {
        capturePending = { resolve, reject };
      });
      globalWorker.postMessage({ type: "capture_frame" });
      try {
        const blob = await capturePromise;
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "frame.png";
        link.click();
        URL.revokeObjectURL(url);
      } catch (err) {
        console.error("BottleShip: Capture failed", err);
      }
    };

    (window as any).renderStats = async () => {
      if (!globalWorker) {
        console.error("BottleShip: Worker not initialized");
        return;
      }
      if (statsPending) {
        console.warn("BottleShip: Stats request already in progress");
        return;
      }
      const statsPromise = new Promise<Record<string, number>>((resolve, reject) => {
        statsPending = { resolve, reject };
      });
      globalWorker.postMessage({ type: "render_stats" });
      try {
        const stats = await statsPromise;
        console.log("BottleShip: Render stats", stats);
      } catch (err) {
        console.error("BottleShip: Stats failed", err);
      }
    };

    const postMsgTimerDiag = (payload: Record<string, unknown>, legacy = false) => {
      if (!globalWorker) {
        console.error("BottleShip: Worker not initialized");
        return;
      }
      globalWorker.postMessage({ type: legacy ? "h3_timer_diag" : "msg_timer_diag", ...payload });
    };
    const postUiGateDiag = (payload: Record<string, unknown>, legacy = false) => {
      if (!globalWorker) {
        console.error("BottleShip: Worker not initialized");
        return;
      }
      globalWorker.postMessage({ type: legacy ? "h3_gate_diag" : "ui_gate_diag", ...payload });
    };

    const bindTimerDiagApi = (prefix: string, legacy: boolean) => {
      (window as any)[`${prefix}SetEnabled`] = (enabled: boolean = true) => {
        postMsgTimerDiag({ enabled: Boolean(enabled) }, legacy);
      };
      (window as any)[`${prefix}SetIntervalMs`] = (logIntervalMs: number = 500) => {
        postMsgTimerDiag({ logIntervalMs: Number(logIntervalMs) }, legacy);
      };
      (window as any)[`${prefix}SetQueueSkipped`] = (queueSkipped: boolean = true) => {
        postMsgTimerDiag({ queueSkipped: Boolean(queueSkipped) }, legacy);
      };
      (window as any)[`${prefix}SetFlushMax`] = (flushMax: number = 4) => {
        postMsgTimerDiag({ flushMax: Number(flushMax) }, legacy);
      };
      (window as any)[`${prefix}GetConfig`] = () => {
        postMsgTimerDiag({}, legacy);
      };
      (window as any)[`${prefix}LogNow`] = () => {
        postMsgTimerDiag({ logNow: true }, legacy);
      };
    };
    bindTimerDiagApi("msgTimerDiag", false);
    bindTimerDiagApi("h3TimerDiag", true); // deprecated alias

    const bindUiGateDiagApi = (prefix: string, legacy: boolean) => {
      (window as any)[`${prefix}SetForceScreenObj`] = (enabled: boolean = true) => {
        postUiGateDiag({ forceScreenObjFallback: Boolean(enabled) }, legacy);
      };
      (window as any)[`${prefix}SetForceAdvMap`] = (enabled: boolean = true) => {
        postUiGateDiag({ forceAdvMapFallback: Boolean(enabled) }, legacy);
      };
      (window as any)[`${prefix}SetForceGameScreenChildList`] = (enabled: boolean = true) => {
        postUiGateDiag({ forceGameScreenChildListFallback: Boolean(enabled) }, legacy);
      };
      (window as any)[`${prefix}GetConfig`] = () => {
        postUiGateDiag({}, legacy);
      };
    };
    bindUiGateDiagApi("uiGateDiag", false);
    bindUiGateDiagApi("h3GateDiag", true); // deprecated alias

    (window as any).enableVerboseLogCapture = (enabled: boolean = true) => {
      if (!globalWorker) {
        console.error("BottleShip: Worker not initialized");
        return;
      }
      globalWorker.postMessage({ type: "log_verbose_enable", enabled });
    };

    const requestVerboseLogExport = () => {
      if (!globalWorker) {
        return Promise.reject(new Error("Worker not initialized"));
      }
      if (verboseLogPending) {
        return Promise.reject(new Error("Log export already in progress"));
      }
      const promise = new Promise<string>((resolve, reject) => {
        verboseLogPending = { resolve, reject };
      });
      globalWorker.postMessage({ type: "log_verbose_export" });
      return promise;
    };

    const downloadVerboseLog = async () => {
      try {
        const text = await requestVerboseLogExport();
        const blob = new Blob([text], { type: "text/plain" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "bottleship-verbose.log";
        link.click();
        URL.revokeObjectURL(url);
      } catch (err) {
        console.error("BottleShip: Log export failed", err);
      }
    };

    (window as any).downloadVerboseLog = downloadVerboseLog;

    const clearVerboseLog = () => {
      if (!globalWorker) {
        console.error("BottleShip: Worker not initialized");
        return;
      }
      globalWorker.postMessage({ type: "log_verbose_clear" });
    };

    (window as any).clearVerboseLog = clearVerboseLog;

    return () => {
      window.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("scroll", resize);
      document.removeEventListener("fullscreenchange", resize);
      resizeObserver.disconnect();
      detachTouch();
      canvas.removeEventListener("pointermove", writePointer);
      canvas.removeEventListener("pointerdown", handlePointerDown);
      canvas.removeEventListener("pointerup", handlePointerUp);
      canvas.removeEventListener("pointerenter", handlePointerEnter);
      canvas.removeEventListener("pointerleave", handlePointerLeave);
      panel?.removeEventListener("pointerdown", handlePanelPointer);
      panel?.removeEventListener("pointermove", handlePanelPointer);
      panel?.removeEventListener("pointerleave", handlePanelLeave);
      canvas.removeEventListener("contextmenu", handleContextMenu);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("pointerdown", unlockAudio);
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", handlePageShow);
      document.removeEventListener("pointerlockchange", handlePointerLockChange);
      // The armed capture-phase listener outlives this effect otherwise, and would keep
      // requesting lock against a stale canvasRef after unmount/remount.
      disarmPointerLockGesture();
      if (pointerLockReleaseTimerRef.current) {
        clearTimeout(pointerLockReleaseTimerRef.current);
        pointerLockReleaseTimerRef.current = null;
      }
      guestCursor.dispose();
      childSurface.dispose();
      // Keep loadApp exposed for buttons
    };
    // Deps are mount-stable only. Pause/load/worker-ready are read via refs
    // (isPausedRef) or module globals (globalWorker), NOT captured here — so a
    // pause or load_bundle does not tear down and recreate the worker wiring,
    // audio engine, input listeners, and window API.
  }, [browserSupport.supported, sabAvailable, isolated]);

  // Gamepad polling + input-status overlay. Split out of the core-I/O effect: a
  // self-contained rAF poll that only needs globalInputView (SAB) and setInputStatus,
  // with its own teardown (cancel rAF + release the gamepad cache). Same mount-stable
  // deps as the core effect; the SAB is created there before this runs (and pollGamepad
  // no-ops until globalInputView exists), so ordering is safe.
  useEffect(() => {
    if (!browserSupport.supported || !sabAvailable || !isolated) return;

    const teardownGamepadCache = initGamepadCache();

    let gamepadRafId: number | null = null;
    let lastGamepadConnected = 0;
    let lastGamepadButtons = 0;
    let lastGamepadAxes = [0, 0, 0, 0];

    // Input-status overlay: derive "game is using the pad" from the worker's
    // guestGamepadSeq counter (bumped on DInput Acquire/GetDeviceState / joyGetPosEx).
    // A bump keeps the "active" state alive for a short window so per-frame polling
    // reads as steady use and a game that stops polling decays back to "connected".
    let lastGuestGamepadSeq = -1;
    let guestActiveUntil = 0;          // performance.now() timestamp the active state expires at
    let shownPadConnected = false;
    let shownGuestActive = false;
    let shownPadLabel: string | null = null;
    const GUEST_ACTIVE_WINDOW_MS = 700;

    const clampAxis = (value: number): number => Math.max(-1, Math.min(1, value || 0));

    const pollGamepad = () => {
      const inputView = globalInputView;
      if (inputView) {
        const livePad = readLiveGamepad();
        if (livePad) rescanGamepads();
        const cachedMeta = getCachedGamepadMeta();
        const pad = livePad;
        const connected = livePad ? 1 : cachedMeta ? 1 : 0;
        let buttonsMask = 0;
        const axes = [0, 0, 0, 0];

        if (pad) {
          const buttons = pad.buttons ?? [];
          for (let i = 0; i < Math.min(16, buttons.length); i++) {
            if (buttons[i]?.pressed) buttonsMask |= (1 << i);
          }
          const rawAxes = pad.axes ?? [];
          for (let i = 0; i < 4; i++) {
            axes[i] = Math.round(clampAxis(rawAxes[i] ?? 0) * 32767);
          }
        }

        const changed = connected !== lastGamepadConnected ||
          buttonsMask !== lastGamepadButtons ||
          axes[0] !== lastGamepadAxes[0] ||
          axes[1] !== lastGamepadAxes[1] ||
          axes[2] !== lastGamepadAxes[2] ||
          axes[3] !== lastGamepadAxes[3];

        if (changed) {
          inputDevice.publishPad({
            connected: connected === 1,
            buttons: buttonsMask,
            axes: [axes[0], axes[1], axes[2], axes[3]],
          }, "hw-pad");
          inputDevice.commit({ immediate: true });
          lastGamepadConnected = connected;
          lastGamepadButtons = buttonsMask;
          lastGamepadAxes = axes;
        }

        // Drive the input-status overlay (independent of the SAB-write gate above).
        const guestSeq = Atomics.load(inputView, INPUT_INDEX.guestGamepadSeq);
        const nowTs = performance.now();
        if (lastGuestGamepadSeq === -1) {
          lastGuestGamepadSeq = guestSeq;
        } else if (guestSeq !== lastGuestGamepadSeq) {
          lastGuestGamepadSeq = guestSeq;
          guestActiveUntil = nowTs + GUEST_ACTIVE_WINDOW_MS;
        }
        const padConnected = connected === 1;
        const guestActive = nowTs < guestActiveUntil;
        const padLabel = livePad ? (livePad.id || "Gamepad") : cachedMeta ? cachedMeta.id : null;
        if (padConnected !== shownPadConnected || guestActive !== shownGuestActive || padLabel !== shownPadLabel) {
          shownPadConnected = padConnected;
          shownGuestActive = guestActive;
          shownPadLabel = padLabel;
          setInputStatus({ padConnected, padLabel, guestActive });
        }
      }
      gamepadRafId = window.requestAnimationFrame(pollGamepad);
    };

    gamepadRafId = window.requestAnimationFrame(pollGamepad);

    return () => {
      if (gamepadRafId !== null) {
        window.cancelAnimationFrame(gamepadRafId);
        gamepadRafId = null;
      }
      teardownGamepadCache();
    };
  }, [browserSupport.supported, sabAvailable, isolated]);

  useEffect(() => {
    // Keyboard Lock: while fullscreen, capture Escape so it reaches the guest as the
    // in-game menu key instead of the browser consuming it to exit fullscreen. The UA
    // still honors a long-press Escape to leave fullscreen, so this is not a trap.
    const kb = (navigator as Navigator & {
      keyboard?: { lock?: (keys?: string[]) => Promise<void>; unlock?: () => void };
    }).keyboard;

    const syncFullscreenState = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      const fs = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
      setIsFullscreen(fs);
      // Lock the WHOLE keyboard, not a key list. A guest binds what it likes — Far Cry's
      // crouch-walk is Ctrl+W, which is also "close tab" — and a UA shortcut cannot be
      // preventDefault'ed, so an un-locked combination takes the tab down mid-game. Naming
      // keys here would mean enumerating every combination every game might bind.
      // The user is not trapped: with the keyboard locked the UA still exits fullscreen on
      // a HELD Escape, and a short Escape reaches the guest as its menu key.
      // Unsupported / not granted → unchanged behaviour, the reserved keys stay the UA's.
      if (fs) kb?.lock?.().catch(() => { /* best-effort */ });
      else kb?.unlock?.();
    };

    document.addEventListener("fullscreenchange", syncFullscreenState);
    document.addEventListener("webkitfullscreenchange", syncFullscreenState as EventListener);
    syncFullscreenState();

    return () => {
      document.removeEventListener("fullscreenchange", syncFullscreenState);
      document.removeEventListener("webkitfullscreenchange", syncFullscreenState as EventListener);
      kb?.unlock?.();
    };
  }, []);

  // Derived states for the new debug overlay
  const isIsolated = isolated;
  const isBufferReady = isBufferInitialized;
  const error = errorMessage;

  // Sync logging state to worker when it changes or worker becomes ready
  useEffect(() => {
    if (globalWorker && workerStatus === "ready") {
      globalWorker.postMessage({ type: "logging_global_enable", enabled: loggingEnabled });
    }
  }, [loggingEnabled, workerStatus]);

  // Toggle logging handler
  const toggleLogging = useCallback(() => {
    const newState = !loggingEnabled;
    setLoggingEnabled(newState);
    localStorage.setItem('bottleship_logging_enabled', String(newState));
  }, [loggingEnabled]);

  // Pause/Resume handler
  const togglePause = useCallback(async () => {
    if (!globalWorker) {
      console.error("BottleShip: Worker not initialized");
      return;
    }
    const newPausedState = !isPaused;
    setIsPaused(newPausedState);
    globalWorker.postMessage({ type: newPausedState ? "pause" : "resume" });
    
    // Silence/restore audio at once instead of waiting for the worker's echo.
    await audioPauseSync?.set(newPausedState);
  }, [isPaused]);

  // A running game is not user activity as far as the OS is concerned, so the screen
  // dims mid-session on a phone or tablet. The lock is dropped by the browser on tab
  // hide and must be re-taken when we come back.
  useEffect(() => {
    if (workerStatus !== "ready" || isPaused) return;
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
    };
    if (!nav.wakeLock) return;

    let sentinel: { release: () => Promise<void> } | null = null;
    let cancelled = false;
    const acquire = () => {
      if (cancelled || document.hidden) return;
      nav.wakeLock!.request("screen")
        .then((s) => { if (cancelled) void s.release(); else sentinel = s; })
        .catch(() => { /* denied (battery saver, no gesture yet) — not worth surfacing */ });
    };
    acquire();
    const onVisible = () => { if (!document.hidden) acquire(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      void sentinel?.release().catch(() => {});
    };
  }, [workerStatus, isPaused]);

  const handleHostAction = useCallback((action: HostAction) => {
    switch (action) {
      case "fullscreen": toggleFullscreenRef.current(); break;
      // The real toggle: the HUD is the only pause affordance on a keyboard-less
      // device, and flipping the flag alone leaves the emulator running with audio
      // that can never resume (isPausedRef then suppresses every resume attempt).
      case "pause": void togglePause(); break;
      case "keyboard": setOskOpen((v) => !v); break;
      case "toggleControls": setControlsHidden((v) => !v); break;
      case "releaseRelative":
        // The touch equivalent of Right Ctrl: give the cursor back without a keyboard.
        userReleasedLockRef.current = true;
        if (document.pointerLockElement) document.exitPointerLock();
        break;
      case "editLayout": break;
    }
  }, [togglePause]);

  const toggleFullscreen = useCallback(async () => {
    const panel = panelRef.current;
    const target = panel ?? canvasRef.current;
    if (!target) return;

    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    const element = target as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };

    // iPhone Safari has no element Fullscreen API at all. Fall back to an immersive
    // CSS mode rather than resolving to undefined and appearing to do nothing.
    if (!target.requestFullscreen && !element.webkitRequestFullscreen) {
      setImmersive((v) => !v);
      return;
    }

    try {
      if (doc.fullscreenElement || doc.webkitFullscreenElement) {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else {
          await doc.webkitExitFullscreen?.();
        }
        return;
      }

      if (target.requestFullscreen) {
        await target.requestFullscreen();
      } else {
        await element.webkitRequestFullscreen?.();
      }
      // These games are landscape. Best-effort: unimplemented on iOS Safari and
      // rejected on Android outside real fullscreen, and neither is an error here.
      const orientation = screen.orientation as ScreenOrientation & {
        lock?: (o: string) => Promise<void>;
      };
      void orientation?.lock?.("landscape").catch(() => {});
    } catch (err) {
      // The game goes on in the window: an error message would cover it and count it as stopped.
      console.warn("BottleShip: the browser refused fullscreen:", err);
    }
  }, []);
  toggleFullscreenRef.current = () => {
    void toggleFullscreen();
  };

  // Dev-panel "Load File..." handler. Returns true when the load was dispatched so
  // DevPanel only resets its file input if the worker was alive (preserves the
  // original `if (file && globalWorker)` guard semantics).
  const handleDevLoadFile = useCallback((file: File): boolean => {
    if (!globalWorker) return false;
    launchedUrlRef.current = null;
    ensurePersistentStorageRequested();
    canvasRef.current?.focus();
    setIsLoadingApp(true);
    setErrorMessage(null);
    setExitInfo(null);
    exitInfoRef.current = null;
    setBundleDisplayName(null);
    audioEngine?.stopAll();
    setLoadingProgress({ phase: "loading", percent: 0, label: "" });
    globalWorker.postMessage({ type: "load_bundle", blob: file });
    return true;
  }, []);

  /** Dev bundle browser: open a bundle through a page reload rather than in place, so a
   *  regression pass never carries the previous game's state into the next one. */
  const handleLaunchBundle = useCallback((url: string) => {
    try {
      sessionStorage.setItem(PENDING_BUNDLE_KEY, url);
      window.location.reload();
    } catch {
      void (window as any).loadApp?.(url); // sessionStorage unavailable — load in place
    }
  }, []);

  const launchesByItself = !!selectedGame && (selectedGame.id !== "dev"
    || ["load", "ingest"].some((name) => new URLSearchParams(window.location.search).get(name)));
  const handleLoadSave = useCallback(async (slot: string) => {
    await requestLoad(savesRpc, slot);
    markLoadRequested(slot);
    const url = launchedUrlRef.current;
    if (!url && hasImportedBundle && launchesByItself) {
      // This address starts another game, and a load needs a page that has not run one yet.
      const params = new URLSearchParams(window.location.search);
      params.set("game", "dev");
      params.delete("load");
      params.delete("ingest");
      window.location.assign(`?${params}`);
      return;
    }
    if (url && !launchesByItself) {
      try { sessionStorage.setItem(PENDING_BUNDLE_KEY, url); } catch { /* the player starts the game again */ }
    }
    window.location.reload();
  }, [launchesByItself, hasImportedBundle]);
  const canSave = workerStatus === "ready" && !isLoadingApp && !loadingProgress && !exitInfo && !errorMessage
    && !!(gameId || bundleDisplayName);

  const handleToggleFpuStrict = useCallback((strict: boolean) => {
    setFpuStrictEnabled(strict);
    globalWorker?.postMessage({ type: "set_fpu_strict", strict });
  }, []);

  // One settings window, shared by the library screen and the in-game view (the
  // in-game "Settings" button and the library gear both open it).
  const settingsDrawer = (
    <SettingsDrawer
      isOpen={mainSettingsOpen}
      onClose={() => setMainSettingsOpen(false)}
      quality={quality}
      onChange={handleQualityChange}
      unsupportedQualityKeys={unsupportedQualityKeys}
      internalScaleSupport={internalScaleSupport}
      overriddenQualityKeys={overriddenQualityKeys}
      uiSettings={uiSettings}
      onUiChange={handleUiChange}
      network={network}
      networkStatus={networkStatus}
      onNetworkChange={handleSettingsNetworkChange}
      statsOverlay={statsOverlayEnabled}
      onToggleStatsOverlay={handleToggleStatsOverlay}
      logStreaming={loggingEnabled}
      onToggleLogStreaming={handleToggleLogStreaming}
      onResetDefaults={handleResetSettings}
      guestResolution={guestResolution}
      renderSize={canvasRenderSize}
      integerScale={integerScaleSize.scale}
      onOpenDevConsole={() => {
        if (browserSupport.supported) window.location.assign("?game=dev");
      }}
    />
  );

  if (!gameIdFromUrl) {
    return (
      <>
        <GameSelectScreen
          games={gamesCatalog ?? []}
          addedGames={addedGames}
          onSelectGame={(game) => {
            if (!launchBlocked) window.location.assign(`?game=${game.id}`);
          }}
          onPlayAdded={(g) => {
            if (!launchBlocked) window.location.assign(`?game=dev&load=${encodeURIComponent(g.url)}`);
          }}
          onRemoveAdded={(g) => {
            removeAddedGame(g.key).then(refreshAddedGames).catch((err) =>
              setErrorMessage(`Failed to remove: ${err instanceof Error ? err.message : String(err)}`),
            );
          }}
          onEditAdded={(g) => setEditingKey(g.key)}
          onChooseLayers={setLayersOf}
          onAddGame={() => {
            if (!launchBlocked) setAddGameOpen(true);
          }}
          onDevMode={() => {
            if (!launchBlocked) window.location.assign("?game=dev");
          }}
          onManageStorage={() => setStorageOpen(true)}
          onSmokeRun={import.meta.env.DEV ? () => setSmokeRunOpen(true) : undefined}
          onOpenSettings={() => setMainSettingsOpen(true)}
          disableSelection={launchBlocked}
          unsupportedMessage={browserUnsupportedMessage}
        />
        {settingsDrawer}
        <VirtualKeyboardSheet open={oskOpen} onClose={() => setOskOpen(false)} />
        <StorageManagerModal isOpen={storageOpen} onClose={() => setStorageOpen(false)} />
        {SmokeRunModal && smokeRunOpen && (
          <Suspense fallback={null}>
            <SmokeRunModal isOpen onClose={() => setSmokeRunOpen(false)} catalog={gamesCatalog} />
          </Suspense>
        )}
        <WgbWizardModal
          isOpen={addGameOpen}
          onClose={() => setAddGameOpen(false)}
          disabled={!browserSupport.supported}
          onPlay={({ files, url }) => {
            // "Play now" can't boot inside the wizard's build-only worker, so route the
            // source through App's existing launch flow (stage to OPFS + navigate, or
            // load-by-url) — the path that already boots a game.
            if (url) {
              window.location.assign(`?game=dev&load=${encodeURIComponent(url)}`);
              return;
            }
            if (files && files.length > 0) {
              stageFilesAndLaunch(files).catch((err) =>
                setErrorMessage(`Failed to stage files: ${err instanceof Error ? err.message : String(err)}`),
              );
            }
          }}
          onEditLibrary={() => {
            setAddGameOpen(false);
            setStorageOpen(true);
          }}
          onPersisted={refreshAddedGames}
        />
        <ManifestEditorModal
          gameKey={editingKey}
          onClose={() => setEditingKey(null)}
          onSaved={refreshAddedGames}
        />
        {layersOf && <LayersModal game={layersOf} onClose={() => setLayersOf(null)} onSaved={refreshAddedGames} />}
        {webgpuBlocked && (
          <WebGPUErrorOverlay probe={webgpuProbe!} detectedBrowser={browserSupport.detectedBrowser} variant="modal" />
        )}
      </>
    );
  }

  if (
    gameIdFromUrl
    && gameIdFromUrl !== "dev"
    && gamesCatalog !== null
    && !selectedGame
  ) {
    return (
      <div style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: "#0a0a0a",
        color: "#e8e8e8",
        fontFamily: "'Segoe UI', system-ui, sans-serif",
        padding: "24px",
        boxSizing: "border-box",
      }}>
        <div style={{
          width: "100%",
          maxWidth: "620px",
          border: "1px solid #3a1919",
          backgroundColor: "#171010",
          borderRadius: "12px",
          padding: "28px",
          display: "flex",
          flexDirection: "column",
          gap: "14px",
        }}>
          <h1 style={{ margin: 0, fontSize: "1.3rem", color: "#ff8f8f" }}>
            Game not found
          </h1>
          <p style={{ margin: 0, color: "#d3c2c2", lineHeight: 1.45 }}>
            No entry for “{gameIdFromUrl}” in games-catalog.json.
          </p>
          <button
            onClick={() => window.location.assign("/")}
            style={{
              marginTop: "8px",
              alignSelf: "flex-start",
              border: "1px solid #5f3b3b",
              backgroundColor: "#241616",
              color: "#f4d8d8",
              borderRadius: "8px",
              padding: "8px 14px",
              cursor: "pointer",
            }}
          >
            Back to library
          </button>
        </div>
      </div>
    );
  }

  if (!browserSupport.supported || policyBlock) {
    return (
      <div style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: "#0a0a0a",
        color: "#e8e8e8",
        fontFamily: "'Segoe UI', system-ui, sans-serif",
        padding: "24px",
        boxSizing: "border-box",
      }}>
        <div style={{
          width: "100%",
          maxWidth: "620px",
          border: "1px solid #3a1919",
          backgroundColor: "#171010",
          borderRadius: "12px",
          padding: "28px",
          display: "flex",
          flexDirection: "column",
          gap: "14px",
        }}>
          {/* Our own heading would put a second language on a screen whose only sentence
              the operator wrote for their audience. */}
          {!policyBlock && (
            <h1 style={{ margin: 0, fontSize: "1.3rem", color: "#ff8f8f" }}>
              Unsupported browser
            </h1>
          )}
          <p style={{
            margin: 0,
            color: policyBlock ? "#f0e2e2" : "#d3c2c2",
            fontSize: policyBlock ? "1.05rem" : undefined,
            lineHeight: 1.45,
          }}>
            {browserUnsupportedMessage}
          </p>
          {/* A policy message is written by the operator for their own audience and already
              says what to do — anything we add here is a second voice, in our language. */}
          {!policyBlock && (
            <p style={{ margin: 0, color: "#9f8c8c", fontSize: "0.92rem" }}>
              Launching games is disabled in this browser. Open the page in an up-to-date Google Chrome or Safari 26+ and try again.
            </p>
          )}
          {/* Under a policy block the library is the same blocked page — offering it back
              is a dead end. */}
          {!policyBlock && (
            <button
              onClick={() => window.location.assign("/")}
              style={{
                marginTop: "8px",
                alignSelf: "flex-start",
                border: "1px solid #5f3b3b",
                backgroundColor: "#241616",
                color: "#f4d8d8",
                borderRadius: "8px",
                padding: "8px 14px",
                cursor: "pointer",
              }}
            >
              Back to library
            </button>
          )}
        </div>
      </div>
    );
  }

  if (webgpuProbe && webgpuBlocked) {
    return (
      <WebGPUErrorOverlay probe={webgpuProbe} detectedBrowser={browserSupport.detectedBrowser} variant="page" />
    );
  }

  return (
    <div
      className={cx(s, "app", uiSettings.lockFullscreenAspect ? "app--fullscreen-aspect-lock" : "app--fullscreen-aspect-free", uiSettings.integerScaling && "app--fullscreen-integer", immersive && "app--immersive", workerStatus === "ready" && showTouchControls && "app--touch")}
      style={
        {
          ["--fullscreen-aspect-w" as string]: String(fullscreenAspect.w),
          ["--fullscreen-aspect-h" as string]: String(fullscreenAspect.h),
          ["--fullscreen-integer-w" as string]: `${integerScaleSize.width}px`,
          ["--fullscreen-integer-h" as string]: `${integerScaleSize.height}px`,
        } as React.CSSProperties
      }
      onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer.files.length > 0) handleDroppedFiles(e.dataTransfer.files);
      }}
    >
      <EmulatorToolbar
        engine={engine}
        title={displayGame!.id === "dev" && !bundleDisplayName ? "Developer console" : gameDisplayName}
        subtitle={!hasImportedBundle && displayGame!.id !== "dev" ? displayGame!.subtitle : undefined}
        network={networkTouched && (
          <NetworkIndicator className={s["emu-topbar-btn"]} status={networkStatus} network={network}
            roomComms={roomComms} onClick={() => setNetworkPanelOpen(true)} />
        )}
        canSave={canSave}
        onSaves={uiSettings.savestates ? () => { setSavesNotice(null); setSavesOpen(true); } : undefined}
        paused={isPaused}
        canPause={workerStatus === "ready" && !isLoadingApp}
        fullscreen={isFullscreen}
        stats={statsOverlayEnabled}
        tools={devPanelOpen}
        onPause={togglePause}
        onFullscreen={toggleFullscreen}
        onStats={() => handleToggleStatsOverlay(!statsOverlayEnabled)}
        onTools={toggleDevPanel}
        onSettings={() => setMainSettingsOpen(true)}
      />

      {displayGame!.id !== "dev" && displayGame!.gogUrl && !hasImportedBundle && (
        <div className={cx(s, "gog-upgrade", isFullscreen && "gog-upgrade--hidden")}>
          <div><strong>Own the full game on GOG?</strong> Drop your offline installer here and play your copy.
            <small>Include setup.exe and every setup-*.bin part. Download your WGB or free cached files in Settings → Storage.</small>
          </div>
          <button className={s["emu-topbar-btn"]} disabled={isLoadingApp} onClick={() => installerInputRef.current?.click()}>Import full game</button>
          <a className={s["emu-info-gog"]} href={displayGame!.gogUrl} target="_blank" rel="noopener noreferrer">Get it on GOG <ArrowRight size={14} aria-hidden /></a>
          <input ref={installerInputRef} type="file" accept=".exe,.bin" multiple hidden onChange={(e) => {
            if (e.target.files?.length) handleDroppedFiles(e.target.files);
            e.target.value = "";
          }} />
        </div>
      )}

      {/* Dev panel */}
      {devPanelOpen && (
        <DevPanel
          engine={engine}
          onLoadFile={handleDevLoadFile}
          onCaptureFrame={() => (window as any).captureFrame?.()}
          onOpenLogViewer={() => setLogViewerOpen(true)}
          onOpenProfiler={() => setProfilerOpen(true)}
          onOpenMemory={() => setMemoryPanelOpen(true)}
          onOpenDebugGpu={() => setDebugGpuOpen(true)}
          onOpenFrameAnalysis={() => setFrameAnalysisOpen(true)}
          onOpenStorage={() => setStorageOpen(true)}
          onOpenBundles={import.meta.env.DEV ? () => setWgbBrowserOpen(true) : undefined}
          onOpenSmokeRun={import.meta.env.DEV ? () => setSmokeRunOpen(true) : undefined}
          onOpenOpfsTool={() => setOpfsToolOpen(true)}
          onOpenRegistryTool={() => setRegistryToolOpen(true)}
          fpuStrictEnabled={fpuStrictEnabled}
          onToggleFpuStrict={handleToggleFpuStrict}
          loggingEnabled={loggingEnabled}
          onToggleLogging={toggleLogging}
        />
      )}

      {/* Canvas */}
      <section
        className={s["app__panel"]}
        ref={panelRef}
        // The guest aspect, for CSS that has to know where the picture ends without a
        // measurement (the portrait HUD sits just under it).
        style={{
          ["--guest-aw" as string]: String(guestResolution.width),
          ["--guest-ah" as string]: String(guestResolution.height),
        }}
      >
        {workerStatus !== "ready" && !loadingProgress && displayGame!.coverUrl && (
          <div className={s["emu-cover-placeholder"]} style={{ backgroundImage: `url(${displayGame!.coverUrl})` }} />
        )}
        <canvas
          ref={canvasRef}
          tabIndex={-1}
          className={cx(s, "app__canvas", uiSettings.canvasFiltering === "pixelated" && "app__canvas--pixelated")}
          style={{ aspectRatio: `${guestResolution.width} / ${guestResolution.height}` }}
        />
        {/* The guest's pointer — the canvas hides the OS one unconditionally. See ./guest-cursor. */}
        <canvas ref={cursorCanvasRef} className={s["app__cursor"]} aria-hidden />
        {workerStatus === "ready" && showTouchControls && (
          <TouchControlLayer
            ref={touchControlsRef}
            layout={activeLayout.layout}
            getPointerScale={guestPerCss}
            sensitivity={uiSettings.touchSensitivity}
            idleFade={uiSettings.touchIdleFade}
            edgeToEdge={immersive}
            onHostAction={handleHostAction}
          />
        )}
        {workerStatus === "ready" && <InputStatusOverlay status={inputStatus} />}
        {workerStatus === "ready" && statsOverlayEnabled && engine && engine !== "v86"
          && globalWorker && !errorMessage && !exitInfo && (
          <PerformanceHud worker={globalWorker} mode={engine} />
        )}
        {workerStatus === "ready" && showTouchHud && (
          <TouchHud
            onHostAction={handleHostAction}
            scheme={activeLayout.presetId}
            onScheme={activeLayout.choosePreset}
            moveKeys={activeLayout.moveKeys}
            onMoveKeys={activeLayout.chooseMoveKeys}
            edgeToEdge={immersive}
          />
        )}
        {workerStatus === "ready" && perfHint && (
          <SlowExecutionHint
            hint={perfHint}
            statsOverlayOn={statsOverlayEnabled}
            onShowStats={() => handleToggleStatsOverlay(true)}
            onDismiss={dismissPerfHint}
          />
        )}
        {workerStatus === "ready" && layerHint && !perfHint && !loadingProgress && !exitInfo && (
          <LayerNotes notes={layerNotes} onDismiss={dismissLayerHint} />
        )}
        {workerStatus === "ready" && networkHint && !perfHint && !layerHint && !loadingProgress && !networkDialogOpen && !exitInfo && (
          <NetworkHint
            canSilence={!!consentGameKey}
            onChooseRoom={() => { dismissNetworkHint(); setNetworkPanelOpen(true); }}
            onSilence={() => { if (consentGameKey) saveRememberedConsent(consentGameKey, { choice: "quiet" }); dismissNetworkHint(); }}
            onDismiss={dismissNetworkHint}
          />
        )}
        {workerStatus === "ready" && (
          <TouchFirstRunHint
            active={showTouchControls}
            trackpad={activeLayout.mode === "trackpad"}
          />
        )}
        {/* The HUD's keyboard action only exists on this screen, so the sheet has to be
            mounted here too — not only in the library return. */}
        <VirtualKeyboardSheet open={oskOpen} onClose={() => setOskOpen(false)} />
        {loadingProgress && !errorMessage && !exitInfo && (
          <LaunchOverlay
            title={gameDisplayName}
            cover={displayGame?.coverUrl}
            progress={loadingProgress}
            notes={layerNotes}
            onSkipAot={() => globalWorker?.postMessage({ type: "skip_pe_aot" })}
          />
        )}
        {!sabAvailable || !isolated ? (
          <div className={s["app__warning"]}>
            <p>SharedArrayBuffer requires COOP/COEP headers and cross-origin isolation.</p>
            {!secureContext && <p>Current context is not secure. Use https:// or localhost.</p>}
            <p>Check the dev server headers and reload the page.</p>
          </div>
        ) : null}
        {/* One modal for everything that interrupts: load/worker errors AND guest exit/crash.
            exitInfo (a running process that died) takes precedence over a plain errorMessage. */}
        <ExitOverlay
          exitInfo={exitInfo}
          errorMessage={errorMessage}
          gameName={gameDisplayName}
          notes={layerNotes}
          onDismissError={() => { setErrorMessage(null); setRefusedLayers(null); }}
          retry={refusedLayers ? {
            label: `Start without ${refusedLayers.titles.length === 1 ? `"${refusedLayers.titles[0]}"` : "these layers"}`,
            run: () => { startWithout(refusedLayers).catch((err) => setErrorMessage(`The choice could not be saved: ${err?.message ?? err}`)); },
          } : undefined}
        />
        {SmokePanel && (
          <Suspense fallback={null}>
            <SmokePanel
              hidden={smokeRunOpen}
              onOpenList={() => setSmokeRunOpen(true)}
              onReturnFocus={() => canvasRef.current?.focus()}
            />
          </Suspense>
        )}
      </section>

      {(displayGame!.id !== "dev" || bundleDisplayName) && (
        <EmulatorInfo
          status={exitInfo ? "Stopped" : errorMessage ? "Error" : loadingProgress ? "Loading" : isPaused ? "Paused"
            : workerStatus === "ready" ? "Playing" : "Ready"}
          engine={engine}
          resolution={guestResolutionKnownRef.current ? guestResolution : undefined}
          description={!hasImportedBundle && displayGame!.id !== "dev" ? displayGame!.description : undefined}
        />
      )}

      {helpTopics && <WinHelp topics={helpTopics} close={() => setHelpTopics(null)} />}
      {messageBox && (
        <MessageBoxModal messageBox={messageBox} onClose={() => setMessageBox(null)} />
      )}
      {fileDialog && (
        <FileDialog key={fileDialog.id} {...fileDialog} />
      )}

      {networkDialogOpen && (
        <NetworkPanel
          key={consentRequest ? "request" : "panel"}
          mode={consentRequest ? "request" : "panel"}
          reason={consentRequest?.reason}
          suggestion={networkSuggestion(window.location.search, window.location.hash, network, DEFAULT_LAN_SERVER)}
          network={network}
          status={networkStatus}
          game={shareableGame}
          canRemember={!!consentGameKey}
          remembered={consentGameKey ? loadRememberedConsent(consentGameKey) : null}
          onForget={() => { if (consentGameKey) saveRememberedConsent(consentGameKey, null); syncConsentStance(); }}
          roomComms={roomComms}
          onConnect={handleConsentConnect}
          onNotNow={handleConsentNotNow}
          onDisconnect={() => {
            // Kept in the address bar, the room would read as an invitation at the next start.
            window.history.replaceState(null, "", networkInviteUrl(window.location.href, null));
            dropNetwork(); settleConsent(false);
          }}
          onClose={() => setNetworkPanelOpen(false)}
        />
      )}

      {savesOpen && canSave && (
        <SavesPanel
          rpc={savesRpc}
          notice={savesNotice}
          reopensFile={!launchedUrlRef.current && (hasImportedBundle || !launchesByItself)}
          onLoad={handleLoadSave}
          onClose={() => { setSavesOpen(false); canvasRef.current?.focus(); }}
        />
      )}

      {settingsDrawer}
      <OpfsTool isOpen={opfsToolOpen} onClose={() => setOpfsToolOpen(false)} />
      {import.meta.env.DEV && (
        <WgbBrowser
          isOpen={wgbBrowserOpen}
          onClose={() => setWgbBrowserOpen(false)}
          onLaunch={handleLaunchBundle}
        />
      )}
      {SmokeRunModal && smokeRunOpen && (
        <Suspense fallback={null}>
          <SmokeRunModal
            isOpen
            onClose={() => { setSmokeRunOpen(false); canvasRef.current?.focus(); }}
            catalog={gamesCatalog}
          />
        </Suspense>
      )}
      <StorageManagerModal isOpen={storageOpen} onClose={() => setStorageOpen(false)} />
      <RegistryTool isOpen={registryToolOpen} onClose={() => setRegistryToolOpen(false)} worker={globalWorker} />
      <DebugLogViewer isOpen={logViewerOpen} onClose={() => setLogViewerOpen(false)} worker={globalWorker} />
      <MemoryPanel isOpen={memoryPanelOpen} onClose={() => setMemoryPanelOpen(false)} worker={globalWorker} />
      <ProfilerPanel isOpen={profilerOpen} onClose={() => setProfilerOpen(false)} worker={globalWorker} />
      <DebugGPUPanel isOpen={debugGpuOpen} onClose={() => setDebugGpuOpen(false)} worker={globalWorker} />
      <FrameAnalysisPanel isOpen={frameAnalysisOpen} onClose={() => setFrameAnalysisOpen(false)} worker={globalWorker} />
    </div>
  );
}
