// Built-in control layouts, as plain data.
//
// Placement rule for the whole set: thumb clusters go in the LETTERBOX BARS, so
// every cluster stays within ~0.42 vmin of its anchored edge (the bar a 4:3 guest
// leaves on a typical phone) and occludes no gameplay. Translucent-over-canvas is
// the fallback for guests whose aspect already matches the device.
//
// The top-right corner belongs to the TouchHud handle — a widget anchored there
// sits underneath it and cannot be pressed, so that corner stays empty.
//
// The two orientations are DIFFERENT layouts, not one stretched:
//   landscape — the picture fills the height; thumb clusters sit in the side bars,
//               movement on the left, actions on the right, utility keys at the top.
//   portrait  — the picture is pinned to the top and the whole bottom bar below it is
//               the control deck, so every widget is BOTTOM-anchored (there is no top
//               bar to anchor to) and sized up: the deck is roomier than a side bar.
//
// Movement clusters are authored as WASD (sticks) or arrows (d-pads) and retargeted at
// runtime by move-keys.ts to whatever the game or the player chose.

import type { Binding } from "../bindings";
import type { Anchor, ControlLayout, ControlWidget, DirBindings } from "./types";

const VK = {
    enter: 0x0d, esc: 0x1b, space: 0x20,
    left: 0x25, up: 0x26, right: 0x27, down: 0x28,
    a: 0x41, d: 0x44, e: 0x45, s: 0x53, w: 0x57,
    lctrl: 0xa2,
} as const;

const key = (vk: number): Binding => ({ t: "key", vk });
const mouse = (button: 0 | 1 | 2): Binding => ({ t: "mouse", button });
const pad = (button: number): Binding => ({ t: "pad", button });

const ARROWS: DirBindings = {
    up: key(VK.up), down: key(VK.down), left: key(VK.left), right: key(VK.right),
};
const WASD: DirBindings = {
    up: key(VK.w), down: key(VK.s), left: key(VK.a), right: key(VK.d),
};

/** The whole panel. resolveRects clamps to the panel, so an over-large box is exact. */
const full = () => ({ anchor: "tl", x: 0, y: 0, w: 4, h: 4 }) as const;

const area = (id: string): ControlWidget => ({ kind: "touchArea", id, rect: full() });

function btn(
    id: string, bind: Binding, label: string,
    anchor: Anchor, x: number, y: number, size: number, toggle?: boolean,
): ControlWidget {
    const w: ControlWidget = {
        kind: "button", id,
        // Every button asks for the letterbox bar. Where one exists it costs the
        // player no picture; where it does not (a 16:9 guest filling a 16:9 screen)
        // resolveRects falls back to the panel and flags it as overlapping.
        rect: { anchor, x, y, w: size, h: size, region: "letterbox" }, bind, label,
    };
    if (toggle) w.toggle = true;
    return w;
}

function layout(
    id: string, name: string, orientation: "landscape" | "portrait",
    mode: ControlLayout["mode"], widgets: ControlWidget[],
): ControlLayout {
    return { id, name, version: 1, orientation, mode, widgets };
}

// --- pointer -------------------------------------------------------------
// Point-and-click: the finger is the cursor, plus the two keys every adventure
// of the era needs — skip a cutscene, confirm a dialog.

const pointerLandscape = layout("pointer", "Pointer", "landscape", "direct", [
    area("play"),
    btn("esc", key(VK.esc), "Esc", "tl", 0.03, 0.03, 0.16),
    btn("enter", key(VK.enter), "Enter", "tl", 0.03, 0.21, 0.16),
]);

const pointerPortrait = layout("pointer", "Pointer", "portrait", "direct", [
    area("play"),
    btn("esc", key(VK.esc), "Esc", "bl", 0.06, 0.08, 0.2),
    btn("enter", key(VK.enter), "Enter", "br", 0.06, 0.08, 0.2),
]);

// --- pointer-rmb ---------------------------------------------------------
// Adventures and strategy titles needing a deliberate, non-timed right click
// (verb menus, deselect) and a scroll surface for inventories. RMB is a LATCH:
// a toggled button gives the same "hold right while I click" the desktop does.

const pointerRmbLandscape = layout("pointer-rmb", "Pointer + RMB", "landscape", "direct", [
    area("play"),
    btn("esc", key(VK.esc), "Esc", "tl", 0.03, 0.03, 0.16),
    btn("rmb", mouse(1), "RMB", "br", 0.04, 0.06, 0.2, true),
    { kind: "wheelStrip", id: "wheel", rect: { anchor: "br", x: 0.04, y: 0.32, w: 0.2, h: 0.44, region: "letterbox" }, step: 40 },
]);

const pointerRmbPortrait = layout("pointer-rmb", "Pointer + RMB", "portrait", "direct", [
    area("play"),
    btn("esc", key(VK.esc), "Esc", "bl", 0.06, 0.08, 0.2),
    btn("rmb", mouse(1), "RMB", "br", 0.06, 0.08, 0.24, true),
    { kind: "wheelStrip", id: "wheel", rect: { anchor: "br", x: 0.36, y: 0.08, w: 0.16, h: 0.3, region: "letterbox" }, step: 40 },
]);

// --- wasd-look -----------------------------------------------------------
// The FPS / driving scheme. The trackpad is the WHOLE panel so look is available
// wherever the right thumb lands; the thumb widgets are declared after it and
// therefore claim their own rects first. The momentary LMB button is what gives
// sustained fire — a trackpad tap can only ever produce single shots.

/**
 * The movement stick FLOATS: its hit zone is the whole bar on its side (half the deck in
 * portrait), and the base re-centres under the thumb wherever it lands. A fixed stick
 * punishes a thumb that lands 1 cm off — that contact either misses or starts at full
 * deflection — and a phone gives no tactile edge to find the centre by.
 */
const moveStick = (anchor: Anchor, x: number, y: number, size: number): ControlWidget => ({
    kind: "stick", id: "move", out: "keys", binds: WASD,
    rect: { anchor, x, y, w: size, h: size, region: "letterbox" },
    deadzone: 0.25, recenter: true, float: true,
});

/** Fire is the primary action, so it is the biggest target and sits where the right
 *  thumb rests; the secondary pair sits in one row above it, the cluster no wider than
 *  that row — it has to fit a landscape side bar and the right half of the portrait deck. */
const actionCluster = (x: number, y: number, fire: number, small: number, gap: number): ControlWidget[] => [
    btn("fire", mouse(0), "Fire", "br", x + (2 * small + gap - fire) / 2, y, fire),
    btn("jump", key(VK.space), "Jump", "br", x, y + fire + gap, small),
    btn("use", key(VK.e), "Use", "br", x + small + gap, y + fire + gap, small),
];

const wasdLookLandscape = layout("wasd-look", "Move + Look", "landscape", "trackpad", [
    { kind: "trackpad", id: "look", rect: full(), taps: true },
    moveStick("bl", 0.03, 0.06, 0.36),
    ...actionCluster(0.03, 0.06, 0.25, 0.15, 0.03),
    btn("esc", key(VK.esc), "Esc", "tl", 0.03, 0.03, 0.15),
]);

const wasdLookPortrait = layout("wasd-look", "Move + Look", "portrait", "trackpad", [
    { kind: "trackpad", id: "look", rect: full(), taps: true },
    moveStick("bl", 0.05, 0.1, 0.42),
    // Stacked, not side by side: a Use button beside Fire lands in the gap the stick's
    // thumb sweeps through, and the right half of the deck is the right thumb's.
    ...actionCluster(0.05, 0.1, 0.27, 0.19, 0.03),
    btn("esc", key(VK.esc), "Esc", "bl", 0.05, 0.62, 0.15),
]);

// --- dpad-buttons --------------------------------------------------------
// Arrow-key 2D titles: platformers, puzzles, menu-driven RPGs.

const dpad = (anchor: Anchor, x: number, y: number, size: number): ControlWidget => ({
    kind: "dpad", id: "dpad", binds: ARROWS, diagonals: true,
    rect: { anchor, x, y, w: size, h: size, region: "letterbox" },
});

const dpadButtonsLandscape = layout("dpad-buttons", "D-pad + Buttons", "landscape", "direct", [
    area("play"),
    dpad("bl", 0.03, 0.06, 0.38),
    btn("a", key(VK.space), "Space", "br", 0.03, 0.06, 0.22),
    btn("b", key(VK.lctrl), "Ctrl", "br", 0.03, 0.31, 0.17),
    btn("esc", key(VK.esc), "Esc", "tl", 0.03, 0.03, 0.15),
    btn("enter", key(VK.enter), "Enter", "tl", 0.03, 0.21, 0.15),
]);

const dpadButtonsPortrait = layout("dpad-buttons", "D-pad + Buttons", "portrait", "direct", [
    area("play"),
    dpad("bl", 0.05, 0.1, 0.44),
    btn("a", key(VK.space), "Space", "br", 0.05, 0.1, 0.26),
    btn("b", key(VK.lctrl), "Ctrl", "br", 0.05 + (0.26 - 0.19) / 2, 0.1 + 0.26 + 0.03, 0.19),
    btn("esc", key(VK.esc), "Esc", "bl", 0.05, 0.62, 0.15),
    btn("enter", key(VK.enter), "Enter", "bl", 0.23, 0.62, 0.15),
]);

// --- pad -----------------------------------------------------------------
// Titles that poll a joystick (DirectInput / winmm). Indices are XInput order,
// which is what the SAB gamepad button slot carries.

function padWidgets(portrait: boolean): ControlWidget[] {
    // Separate the analog axes and the POV hat. Many games only navigate
    // menus with the hat, even when they take analog steering in a race.
    const cx = portrait ? 0.235 : 0.21;
    const cy = portrait ? 0.225 : 0.23;
    const face = portrait ? 0.14 : 0.13;
    const step = face;
    const stick = portrait ? 0.38 : 0.36;
    const aux = portrait ? 0.245 : 0.31;
    const row = portrait ? 0.443 : 0.465;
    const side = portrait ? 0.04 : cx - aux / 2;
    const diamond = (id: string, button: number, x: number, y: number) =>
        btn("pad-" + id.toLowerCase(), pad(button), id, "br", x - face / 2, y - face / 2, face);
    const top = (right: boolean, label: string, button: number, order: number): ControlWidget => {
        const utility = order === 2;
        const w = portrait ? (utility ? 0.16 : 0.2) : 0.123;
        const h = portrait ? 0.13 : 0.14;
        const x = portrait ? (utility ? 0.317 : 0.027 + order * 0.225) : 0.013 + order * 0.137;
        const y = portrait ? (utility ? 0.5 : 0.715) : 0.03;
        const anchor = portrait ? (right ? "br" : "bl") : (right ? "tr" : "tl");
        return {
            kind: "button", id: "pad-" + label.toLowerCase(), label, bind: pad(button),
            rect: { anchor, x, y, w, h, region: "letterbox" },
        };
    };
    return [
        area("play"),
        {
            kind: "stick", id: "lstick", out: "pad", axis: 0,
            rect: { anchor: "bl", x: cx - stick / 2, y: cy - stick / 2, w: stick, h: stick, region: "letterbox" },
            deadzone: 0.16,
        },
        {
            kind: "dpad", id: "pad-hat", diagonals: true,
            binds: { up: pad(12), down: pad(13), left: pad(14), right: pad(15) },
            rect: { anchor: "bl", x: side, y: row, w: aux, h: aux, region: "letterbox" },
        },
        {
            kind: "stick", id: "rstick", out: "pad", axis: 2,
            rect: { anchor: "br", x: side, y: row, w: aux, h: aux, region: "letterbox" },
            deadzone: 0.16,
        },
        diamond("A", 0, cx, cy - step), diamond("B", 1, cx - step, cy),
        diamond("X", 2, cx + step, cy), diamond("Y", 3, cx, cy + step),
        top(false, "LB", 4, 0), top(false, "LT", 6, 1), top(false, "Back", 8, 2),
        top(true, "RB", 5, 0), top(true, "RT", 7, 1), top(true, "Start", 9, 2),
    ];
}

const padLandscape = layout("pad", "Gamepad", "landscape", "direct", padWidgets(false));
const padPortrait = layout("pad", "Gamepad", "portrait", "direct", padWidgets(true));

export const PRESET_IDS = ["pointer", "pointer-rmb", "wasd-look", "dpad-buttons", "pad"] as const;
export type PresetId = (typeof PRESET_IDS)[number];

const BY_ID: Record<PresetId, { landscape: ControlLayout; portrait: ControlLayout }> = {
    "pointer": { landscape: pointerLandscape, portrait: pointerPortrait },
    "pointer-rmb": { landscape: pointerRmbLandscape, portrait: pointerRmbPortrait },
    "wasd-look": { landscape: wasdLookLandscape, portrait: wasdLookPortrait },
    "dpad-buttons": { landscape: dpadButtonsLandscape, portrait: dpadButtonsPortrait },
    "pad": { landscape: padLandscape, portrait: padPortrait },
};

/** Every built-in layout, both orientations. */
export const PRESETS: readonly ControlLayout[] = PRESET_IDS.flatMap(
    (id) => [BY_ID[id].landscape, BY_ID[id].portrait],
);

export const isPresetId = (x: unknown): x is PresetId =>
    typeof x === "string" && (PRESET_IDS as readonly string[]).includes(x);

/** Unknown ids fall back to `pointer` — the layout that suits anything. */
export function getPreset(id: string, orientation: "landscape" | "portrait"): ControlLayout {
    const entry = BY_ID[isPresetId(id) ? id : "pointer"];
    return orientation === "portrait" ? entry.portrait : entry.landscape;
}
