/**
 * MessageBox: a dialog of USER itself. It runs on the dialog manager like one of the program, and its
 * procedure has an address there, so that hooks, subclassing and messages of other threads reach it.
 */
import { System } from '../../core/system';
import { Marshaler } from '../../core/memory/marshaler';
import { Mem } from '../../core/memory/mem-accessor';
import type { ThunkImplementation, ThunkResult, X86Context } from '../../core/thunking/thunk-dispatcher';
import { TimeService } from '../../runtime/time';
import { messageBoxClosed, messageBoxShown } from '../../runtime/dialog-bridge';
import {
    defaultMessageBoxButton, ID_ICON, IDCANCEL, IDHELP, layoutMessageBox, messageBoxAnswer, messageBoxButtonId, messageBoxButtons, messageBoxCloses,
    messageBoxCopy, messageBoxError, messageBoxIcon, messageBoxStopsThread, messageBoxTimeout, type MessageBoxMeasure,
} from '../../winapi/user32/message-box';
import type { Sending } from '../../winapi/user32/sending';
import { loadIconFromPeResource } from '../kernel32/icon-extractor';
import { gdiTextMetrics, wrapEditText } from '../win32-text';
import { setClipboardText } from './clipboard-text';
import { cancelDialog, collectSubtreePostOrder, createDialogFont, endModalDialog, resolveModalOwner, runModalDialog } from './dialog';
import { applyStaticSetImageAutoSize } from './dialog-control-messages';
import { CAPTION_FONT, closeButtonRect, messageBoxes, type MessageBox } from './message-box-frame';
import {
    controlImageHandles, finalizeWindowDestroy, findChildByControlId, getVirtualScreenRect, registerWindowDestroyObserver, windows, type WindowInfo,
} from './shared-state';
import { loadStringFromPE } from './system';
import { resolveModuleWndProcStub } from './system-classes';
import { getSystemIconHandle } from './system-icons';
import { getWindowFrameMetrics, pointOf } from './window-geometry';
import { converse } from './window-guest';

const WM_INITDIALOG = 0x0110, WM_COMMAND = 0x0111, WM_HELP = 0x0053, WM_COPY = 0x0301, WM_KEYDOWN = 0x0100, WM_LBUTTONUP = 0x0202;
const VK_CONTROL = 0x11, VK_INSERT = 0x2D, VK_C = 0x43;
const WS_CHILD = 0x40000000, WS_DISABLED = 0x08000000;
const IMAGE_ICON = 1, MB_USERICON = 0x80, HELPINFO_WINDOW = 1, HELPINFO_SIZE = 28;

// The window can go without its loop: when its thread ends, for example.
registerWindowDestroyObserver(hwnd => {
    const window = windows.get(hwnd), box = window && messageBoxes.get(window);
    if (box?.shown) messageBoxClosed(box.shown);
});

/** Measures with the fonts that the box is drawn with. */
function measure(): MessageBoxMeasure {
    const { gdiContext } = System.getInstance(), screen = getVirtualScreenRect();
    const frame = getWindowFrameMetrics(0x80C801C5, 0x101, false);
    const inFont = <T>(css: string | null, use: (ctx: OffscreenCanvasRenderingContext2D) => T): T => {
        const hdc = gdiContext.createOverlayDC(), ctx = gdiContext.getDC(hdc)!;
        ctx.save();
        if (css !== null) ctx.font = css;
        try {
            return use(ctx);
        } finally {
            ctx.restore();
            gdiContext.releaseDC(hdc);
        }
    };
    return {
        screen: { width: screen.right - screen.left, height: screen.bottom - screen.top },
        frame: { left: frame.padSide, right: frame.padSide, top: frame.padTop, bottom: frame.padBottom },
        caption: text => inFont(CAPTION_FONT, ctx => ctx.measureText(text).width),
        text: (text, width) => {
            const font = createDialogFont('MS Shell Dlg', 8);
            const size = inFont(gdiContext.getFontCss(font), ctx => {
                const widthOf = (line: string): number => ctx.measureText(line).width;
                const lines = wrapEditText(text, width, widthOf);
                return { width: Math.ceil(Math.max(...lines.map(widthOf))), height: lines.length * gdiTextMetrics(ctx).height };
            });
            gdiContext.deleteObject(font);
            return size;
        },
    };
}

/** The enabled top-level windows of the calling thread, also hidden ones. */
function windowsOfThread(): number[] {
    const { windowManager, scheduler } = System.getInstance(), thread = scheduler.getCurrentThreadId();
    return [...windows.values()].filter(({ handle, style }) => (style & (WS_CHILD | WS_DISABLED)) === 0
        && windowManager.getWindowOwnerThread(handle) === thread).map(({ handle }) => handle);
}

/** Presses a button for the page or the harness. For one that the box does not have it is the default button. */
function press(hwnd: number, type: number, result: number): void {
    const { windowManager, scheduler } = System.getInstance();
    const id = messageBoxButtonId(type, messageBoxButtons(type).includes(result) ? result : defaultMessageBoxButton(type));
    windowManager.postMessage(hwnd, WM_COMMAND, id, findChildByControlId(hwnd, id)?.handle ?? 0);
    scheduler.wakeMessageWaiters();
}

/** Takes the box from the screen when the program is over and runs no code. */
function remove(hwnd: number): void {
    for (const each of collectSubtreePostOrder(hwnd)) if (windows.has(each)) finalizeWindowDestroy(each);
}

function copy(mem: Uint8Array, hwnd: number, { caption, text, type }: MessageBox): void {
    setClipboardText(mem, hwnd, messageBoxCopy(caption, text, type));
}

function initialize(hwnd: number, { type }: MessageBox): void {
    const ok = findChildByControlId(hwnd, messageBoxButtons(type)[0]!), dialog = windows.get(hwnd)!;
    if (ok) ok.controlId = messageBoxButtonId(type, ok.controlId!);
    dialog.dialogDefaultId = messageBoxButtonId(type, defaultMessageBoxButton(type));
    System.getInstance().windowManager.setFocus(findChildByControlId(hwnd, dialog.dialogDefaultId)?.handle ?? hwnd);
}

function help(ctx: X86Context, hwnd: number, { owner, helpId = 0, helpProcedure = 0 }: MessageBox): number | ThunkResult {
    if (!owner && !helpProcedure) return 1;
    const { process, inputManager } = System.getInstance(), { x, y } = inputManager.getMouseState();
    const info = process!.memory.alloc(HELPINFO_SIZE, 'HEAP', 'rw');
    [HELPINFO_SIZE, HELPINFO_WINDOW, IDHELP, findChildByControlId(hwnd, IDHELP)?.handle ?? 0, helpId, x, y].forEach((value, i) => Mem.writeUint32(info + i * 4, value >>> 0));
    return converse(ctx, (function* (): Sending {
        yield helpProcedure ? { address: helpProcedure, args: [info] } : { hwnd: owner, message: WM_HELP, wParam: 0, lParam: info };
        process!.memory.free(info);
        return 1;
    })(), 'MessageBox:help', 16);
}

function procedure(ctx: X86Context, mem: Uint8Array, [hwnd, message, wParam, lParam]: number[]): number | ThunkResult {
    const window = windows.get(hwnd!), box = window && messageBoxes.get(window);
    if (box === undefined) return 0;
    switch (message) {
        case WM_INITDIALOG:
            initialize(hwnd!, box);
            // The focus is set already.
            return 0;
        case WM_COMMAND: {
            const id = wParam! & 0xFFFF;
            if (!findChildByControlId(hwnd!, id) || !messageBoxButtons(box.type).includes(messageBoxAnswer(box.type, id))) return 1;
            if (id === IDHELP) return help(ctx, hwnd!, box);
            endModalDialog(hwnd!, messageBoxAnswer(box.type, id));
            return 1;
        }
        case WM_COPY:
            copy(mem, hwnd!, box);
            return 1;
        case WM_LBUTTONUP: {
            // We do not have the messages of the title bar, so a click there has negative coordinates.
            const { x, y, w, h } = closeButtonRect(window!);
            const point = pointOf(lParam!), left = window!.x + point.x, top = window!.y + point.y;
            if (messageBoxCloses(box.type) && left >= x && left < x + w && top >= y && top < y + h) cancelDialog(hwnd!);
            return 0;
        }
        default:
            return 0;
    }
}

function open(ctx: X86Context, mem: Uint8Array, box: MessageBox, stackCleanup: number, wide: boolean): number | ThunkResult {
    const { type, owner, caption, text } = box, { scheduler, inputManager } = System.getInstance();
    const error = messageBoxError(type, owner);
    if (error !== 0) {
        scheduler.setLastError(error);
        return { value: 0, stackCleanup };
    }
    const deadline = box.milliseconds === undefined ? Infinity : TimeService.getInstance().nowMs() + box.milliseconds;
    let hwnd = 0;
    return runModalDialog(ctx, mem, 0, resolveModalOwner(owner), resolveModuleWndProcStub('user32', 'MessageBoxDlgProc'), 0, 'MessageBox', 0, stackCleanup, wide, {
        ...layoutMessageBox(text, caption, type, measure()),
        disables: messageBoxStopsThread(type, owner) ? windowsOfThread() : [],
        quit: messageBoxAnswer(type, defaultMessageBoxButton(type)),
        created(dialog: WindowInfo): void {
            hwnd = dialog.handle;
            messageBoxes.set(dialog, box);
            const picture = findChildByControlId(hwnd, ID_ICON), icon = messageBoxIcon(type);
            const handle = icon === MB_USERICON ? box.icon ?? 0 : icon && getSystemIconHandle(icon);
            if (picture && handle) {
                controlImageHandles.set(picture.handle, handle);
                applyStaticSetImageAutoSize(picture, IMAGE_ICON, handle);
            }
        },
        shown(): void {
            box.shown = messageBoxShown(text, caption, type, result => press(hwnd, type, result), () => remove(hwnd));
        },
        key(message: number, key: number): boolean {
            if (message !== WM_KEYDOWN || (key !== VK_C && key !== VK_INSERT) || (inputManager.getKeyState(VK_CONTROL) & 0x8000) === 0) return false;
            copy(System.getInstance().process!.getCurrentMemory(), hwnd, box);
            return true;
        },
        expired: () => TimeService.getInstance().nowMs() >= deadline ? messageBoxTimeout(type) : undefined,
    });
}

/** A string, or for MessageBoxIndirect the number of one in the resources of the program. */
function readText(mem: Uint8Array, module: number, pointer: number, wide: boolean): string | undefined {
    if (pointer === 0) return undefined;
    if (pointer < 0x10000) return loadStringFromPE(mem, module, pointer) ?? undefined;
    return wide ? Marshaler.readWideString(mem, pointer) : Marshaler.readString(mem, pointer);
}

function readIcon(mem: Uint8Array, module: number, name: number, wide: boolean): number {
    if (name === 0) return 0;
    if (module === 0) return getSystemIconHandle(name);
    const base = System.getInstance().process?.moduleRegistry.resolvePeModuleBase(module) ?? module;
    return loadIconFromPeResource(mem, base, name < 0x10000 ? name : wide ? Marshaler.readWideString(mem, name) : Marshaler.readString(mem, name)) ?? 0;
}

export function registerMessageBoxExports(exports: Record<string, ThunkImplementation>): void {
    exports['MessageBoxDlgProc'] = (ctx, mem, args) => procedure(ctx, mem, args);
    for (const [suffix, wide] of [['A', false], ['W', true]] as const) {
        /** The language of MessageBoxEx would be that of the buttons. Ours are English. */
        const register = (name: string, count: number): void => {
            exports[name + suffix] = (ctx, mem, args) => open(ctx, mem, {
                owner: args[0]!, text: readText(mem, 0, args[1]!, wide) ?? '', caption: readText(mem, 0, args[2]!, wide) ?? 'Error', type: args[3]!,
                // Zero and INFINITE wait for the user.
                milliseconds: count === 6 && args[5] !== 0 && args[5]! >>> 0 !== 0xFFFFFFFF ? args[5]! >>> 0 : undefined,
            }, count * 4, wide);
        };
        register('MessageBox', 4);
        register('MessageBoxEx', 5);
        register('MessageBoxTimeout', 6);
        exports['MessageBoxIndirect' + suffix] = (ctx, mem, args) => {
            const field = (index: number): number => Mem.readUint32(args[0]! + index * 4) ?? 0;
            const module = field(2), type = field(5);
            return open(ctx, mem, {
                owner: field(1), text: readText(mem, module, field(3), wide) ?? '', caption: readText(mem, module, field(4), wide) ?? 'Error', type,
                icon: messageBoxIcon(type) === MB_USERICON ? readIcon(mem, module, field(6), wide) : 0, helpId: field(7), helpProcedure: field(8),
            }, 4, wide);
        };
    }
}
