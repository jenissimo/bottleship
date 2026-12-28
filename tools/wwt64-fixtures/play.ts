import { openGame } from "./browser";

type Variant = Parameters<typeof openGame>[0];
type Phase = "loading" | "ready" | "playing" | "paused" | "over" | "error";
const labels: Record<Phase, string> = {
    loading: "Загрузка…", ready: "Начать игру", playing: "Пауза",
    paused: "Продолжить", over: "Сыграть ещё", error: "Повторить",
};
const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const action = button("action");
const restart = button("restart");
const left = button("left");
const right = button("right");
const versions = document.querySelectorAll<HTMLButtonElement>("[data-api]");
const canvas = document.querySelector<HTMLCanvasElement>("#screen")!;
const context = canvas.getContext("2d", { alpha: false })!;
const image = context.createImageData(64, 64);
const stats = document.getElementById("stats")!;
const status = document.getElementById("status")!;
const best = document.getElementById("best")!;
const error = document.getElementById("error")!;
const recordKey = "bottleship.lumen-drift.best";

let record = 0;
try {
    record = Number(localStorage.getItem(recordKey)) >>> 0;
} catch { /* Session-only record if storage is blocked. */ }
best.textContent = String(record).padStart(4, "0");

let phase: Phase = "loading";
let variant: Variant = "d3d11";
let session: Awaited<ReturnType<typeof openGame>> | undefined;
let loadPending = false;
let resetPending = false;
let busy = false;
let stopped = false;
let animation = 0;
let due = 0;
const interval = 1000 / 60;

// A tap shorter than the worker round trip still applies for one guest step.
const held = new Map<string | number, number>();
let taps = 0;
let directions = 0;
function syncInput() {
    directions = 0;
    for (const bit of held.values()) directions |= bit;
    left.classList.toggle("held", !!(directions & 1));
    right.classList.toggle("held", !!(directions & 2));
}

function setPhase(next: Phase) {
    phase = next;
    if (next !== "playing") {
        held.clear();
        taps = 0;
        syncInput();
    }
    action.disabled = next === "loading";
    restart.disabled = action.disabled || next === "error";
    left.disabled = right.disabled = next !== "playing" && next !== "ready";
    document.getElementById("action-label")!.textContent = labels[next];
    document.getElementById("action-icon")!.setAttribute("d",
        next === "playing" ? "M3 2h5v16H3zM12 2h5v16h-5z" : "M4 2v16l14-8z");
    document.getElementById("overlay")!.hidden = next !== "paused" && next !== "loading" && next !== "error";
    const message = next === "paused" ? "Пауза" : next === "error" ? "Не удалось запустить игру" : "Загрузка…";
    document.getElementById("message")!.textContent = message;
    error.hidden = next !== "error";
    status.textContent = next === "over" ? "Игра окончена. " + stats.textContent :
        next === "ready" ? "Игра готова. Нажмите пробел или стрелку." :
        next === "playing" ? "Игра началась" : message;
}

function display(pixels: Uint8Array, state: Uint32Array) {
    if (pixels.byteLength !== image.data.length || state.length !== 8) throw new Error("Неверный формат кадра или состояния игры.");
    image.data.set(pixels);
    context.putImageData(image, 0, 0);
    const [, score, lives, , over, wave] = state;
    if (score > record) {
        record = score;
        best.textContent = String(record).padStart(4, "0");
        try {
            localStorage.setItem(recordKey, String(record));
        } catch { /* Keep the in-memory record. */ }
    }
    const summary = `Очки: ${score}. Жизни: ${lives}. Волна: ${wave}.`;
    if (stats.textContent !== summary) stats.textContent = summary;
    if (over) setPhase("over");
    else if (phase === "loading") setPhase("ready");
}

function schedule() {
    if (!stopped && !busy && !animation && (loadPending || resetPending || phase === "playing")) {
        animation = requestAnimationFrame(step);
    }
}

function explain(reason: unknown) {
    const detail = (reason instanceof Error ? reason.message : String(reason)).split("\n", 1)[0];
    if (detail.includes("WebGPU adapter unavailable")) {
        return "WebGPU недоступен. Откройте игру по HTTPS или на localhost в браузере с поддержкой WebGPU.";
    }
    if (detail.includes("Cannot load") && detail.includes(".exe")) {
        return "Не найден файл игры. Выполните в PowerShell ./tools/wwt64-fixtures/build.ps1 -Game и повторите запуск.";
    }
    return detail;
}

// Serialize device changes, resets and frames. Ignore a stale result if
// another version or a reset was requested while the worker was running.
async function step(now: number) {
    animation = 0;
    if (!loadPending && !resetPending) {
        if (phase !== "playing") return;
        if (now + 0.75 < due) return schedule();
    }
    due = Math.max(due + interval, now + interval / 2);
    busy = true;
    try {
        if (loadPending) {
            loadPending = false;
            session?.close();
            session = undefined;
            session = await openGame(variant);
            if (stopped || loadPending) return;
        }
        const keys = resetPending ? 4 : directions | taps;
        if (!resetPending) taps = 0;
        resetPending = false;
        const result = await session!.frame(keys);
        if (!stopped && !loadPending && !resetPending) display(result.pixels, result.state);
    } catch (reason) {
        session?.close();
        session = undefined;
        if (!stopped && !loadPending) {
            resetPending = false;
            console.error(reason);
            error.textContent = explain(reason);
            setPhase("error");
        }
    } finally {
        busy = false;
        if (stopped) session?.close();
        schedule();
    }
}

function load(next: Variant) {
    variant = next;
    for (const item of versions) item.setAttribute("aria-pressed", String(item.dataset.api === variant));
    loadPending = resetPending = true;
    setPhase("loading");
    schedule();
}

function start(reset = false) {
    if (phase === "loading" || phase === "error") return;
    if (reset) resetPending = true;
    due = performance.now();
    setPhase("playing");
    schedule();
}

function toggle() {
    if (phase === "error") load(variant);
    else if (phase === "playing") setPhase("paused");
    else start(phase === "over");
}

function pause() {
    if (phase === "playing") setPhase("paused");
}

function press(source: string | number, bit: number) {
    if (phase === "ready") start();
    if (phase !== "playing") return;
    held.set(source, bit);
    taps |= bit;
    syncInput();
}

function release(source: string | number) {
    if (held.delete(source)) syncInput();
}

for (const item of versions) {
    item.title = "Смена версии начинает игру заново";
    item.addEventListener("click", event => {
        if (event.detail) item.blur();
        const next = item.dataset.api as Variant;
        if (variant !== next || phase === "error") load(next);
    });
}
action.addEventListener("click", toggle);
restart.addEventListener("click", event => {
    if (event.detail) restart.blur();
    start(true);
});
for (const [control, bit] of [[left, 1], [right, 2]] as const) {
    control.addEventListener("pointerdown", event => {
        if (event.button !== 0) return;
        event.preventDefault();
        control.setPointerCapture(event.pointerId);
        press(event.pointerId, bit);
    });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
        control.addEventListener(type, event => release(event.pointerId));
    }
    control.addEventListener("click", event => {
        if (event.detail === 0) {
            press("click", bit);
            release("click");
        }
    });
}

const moves: Record<string, number> = { ArrowLeft: 1, KeyA: 1, ArrowRight: 2, KeyD: 2 };
window.addEventListener("keydown", event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const code = event.code;
    if (code === "Space" && event.target instanceof HTMLButtonElement && event.target !== action) return;
    if (!moves[code] && !["Space", "KeyP", "Escape", "KeyR"].includes(code)) return;
    event.preventDefault();
    if (event.repeat) return;
    if (moves[code]) press(code, moves[code]);
    else if (code === "KeyR") start(true);
    else if (code === "Escape") pause();
    else toggle();
});
window.addEventListener("keyup", event => release(event.code));
window.addEventListener("blur", pause);
document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); });
window.addEventListener("pagehide", event => {
    pause();
    if (event.persisted) return;
    stopped = true;
    cancelAnimationFrame(animation);
    if (!busy) session?.close();
});

load(variant);
