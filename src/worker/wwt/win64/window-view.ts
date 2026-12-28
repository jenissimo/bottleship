import type { User32ClassInfo } from "../../modules/user32/class";
import { getWindowFrameMetrics, type FramedWindow, type WindowFrame } from "../../modules/user32/window-geometry";
import type { WindowObject } from "../../runtime/windowing/window-manager";

const WS_CHILD = 0x40000000;

/**
 * A window of an AMD64 program in the window table of user32. All of it that both have lives in the
 * object of the window manager, so there is nothing to keep in step.
 */
export class WindowView implements FramedWindow {
    readonly children: number[] = [];
    /** 0 when no code of the program answers for the window. */
    wndProc: number;
    readonly classId: number;
    lastActivePopupHwnd?: number;
    activationDelivered?: boolean;
    createInProgress?: boolean;
    sizeMovePending?: boolean;
    pendingDestroy?: boolean;
    readonly hMenu?: number;
    controlId?: number;
    userDataUpper?: number;
    unicode?: boolean;
    readonly cbWndExtra: number;
    readonly extraBytes: Uint32Array;
    private layout: WindowFrame;

    /** `menu` is what CreateWindowEx gets as hMenu: the id of a child, the menu of any other window. */
    constructor(private readonly window: WindowObject, windowClass: User32ClassInfo, menu: number, public hInstance: number, wide: boolean) {
        this.classId = windowClass.atom;
        if (!windowClass.appRegistered) this.unicode = wide;
        this.cbWndExtra = windowClass.cbWndExtra;
        this.extraBytes = new Uint32Array(Math.ceil(this.cbWndExtra / 4));
        this.wndProc = windowClass.appRegistered ? windowClass.lpfnWndProc : 0;
        if ((window.style & WS_CHILD) !== 0) this.controlId = menu;
        else this.hMenu = menu || undefined;
        this.layout = this.frame = getWindowFrameMetrics(window.style, window.exStyle, !!this.hMenu);
    }

    /** The frame of the last layout. Another style changes it only with SWP_FRAMECHANGED. */
    get frame() { return this.layout; }
    set frame(frame) {
        const child = (this.window.style & WS_CHILD) !== 0;
        this.layout = frame;
        this.window.clientOffsetX = child ? 0 : frame.padSide;
        this.window.clientOffsetY = child ? 0 : frame.padTop;
    }

    get handle() { return this.window.hwnd; }
    get nativeClassName() { return this.window.wndClass.name; }
    get parent() { return this.window.parent || undefined; }
    set parent(value) { this.window.parent = value ?? 0; }
    get title() { return this.window.title; }
    set title(value) { this.window.title = value; }
    get style() { return this.window.style; }
    set style(value) { this.window.style = value; }
    get exStyle() { return this.window.exStyle; }
    set exStyle(value) { this.window.exStyle = value; }
    get userData() { return this.window.userData; }
    set userData(value) { this.window.userData = value; }
    get visible() { return this.window.visible; }
    set visible(value) { this.window.visible = value; }
    get x() { return this.window.rect.x; }
    set x(value) { this.window.rect.x = value; }
    get y() { return this.window.rect.y; }
    set y(value) { this.window.rect.y = value; }
    get width() { return this.window.rect.w; }
    set width(value) { this.window.rect.w = value; }
    get height() { return this.window.rect.h; }
    set height(value) { this.window.rect.h = value; }
}
