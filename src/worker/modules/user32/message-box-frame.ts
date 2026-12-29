/** The message boxes that are open, and their title bar. Other dialogs do not have one here yet, and games place them without it. */
import { messageBoxCloses } from '../../winapi/user32/message-box';
import {
    COLOR_ACTIVECAPTION, COLOR_ACTIVECAPTION_GRADIENT, COLOR_BTNFACE, COLOR_BTNHILIGHT, COLOR_BTNTEXT, COLOR_GRAYTEXT, drawRaisedEdge, type Ctx2D,
} from './classic-theme';
import { getAbsoluteWindowPosition, type WindowInfo } from './shared-state';
import { windowRectFromClientRect } from './window-geometry';

export const CAPTION_FONT = "bold 11px 'Liberation Sans', sans-serif";

const BUTTON_WIDTH = 16, BUTTON_HEIGHT = 14, EDGE = 3;

export interface MessageBox {
    readonly owner: number;
    readonly text: string;
    readonly caption: string;
    readonly type: number;
    readonly icon?: number;
    readonly helpId?: number;
    /** Gets the HELPINFO instead of the owner. */
    readonly helpProcedure?: number;
    readonly milliseconds?: number;
    /** Its number for the page and the harness, once it is on the screen. */
    shown?: number;
}

/** They are above everything that a game shows. */
// @refuse(a message box is open)
export const messageBoxes = new WeakMap<WindowInfo, MessageBox>();

export interface FrameRect { x: number; y: number; w: number; h: number }

/** The whole window on the screen. */
export function messageBoxRect(window: WindowInfo): FrameRect {
    const { x, y } = getAbsoluteWindowPosition(window), { left, top, right, bottom } = windowRectFromClientRect(window, x, y);
    return { x: left, y: top, w: right - left, h: bottom - top };
}

export function closeButtonRect(window: WindowInfo): FrameRect {
    const { x, y, w } = messageBoxRect(window), bar = window.y - y - EDGE;
    return { x: x + w - EDGE - BUTTON_WIDTH - 2, y: y + EDGE + Math.floor((bar - BUTTON_HEIGHT) / 2), w: BUTTON_WIDTH, h: BUTTON_HEIGHT };
}

export function paintMessageBoxFrame(ctx: Ctx2D, window: WindowInfo): void {
    const { x, y, w, h } = messageBoxRect(window), close = closeButtonRect(window);
    const barHeight = window.y - y - EDGE - 1;
    drawRaisedEdge(ctx, x, y, w, h);

    const shade = ctx.createLinearGradient(x + EDGE, 0, x + w - EDGE, 0);
    shade.addColorStop(0, COLOR_ACTIVECAPTION);
    shade.addColorStop(1, COLOR_ACTIVECAPTION_GRADIENT);
    ctx.fillStyle = shade;
    ctx.fillRect(x + EDGE, y + EDGE, w - 2 * EDGE, barHeight);

    ctx.save();
    ctx.beginPath();
    ctx.rect(x + EDGE, y + EDGE, close.x - x - EDGE - 2, barHeight);
    ctx.clip();
    ctx.font = CAPTION_FONT;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = COLOR_BTNHILIGHT;
    ctx.fillText(window.title, x + EDGE + 4, y + EDGE + barHeight / 2 + 0.5);
    ctx.restore();

    ctx.fillStyle = COLOR_BTNFACE;
    ctx.fillRect(close.x, close.y, close.w, close.h);
    drawRaisedEdge(ctx, close.x, close.y, close.w, close.h);
    ctx.fillStyle = messageBoxCloses(messageBoxes.get(window)?.type ?? 0) ? COLOR_BTNTEXT : COLOR_GRAYTEXT;
    for (let i = 0; i < 7; i++) {
        ctx.fillRect(close.x + 4 + i, close.y + 3 + i, 2, 1);
        ctx.fillRect(close.x + 10 - i, close.y + 3 + i, 2, 1);
    }
}
