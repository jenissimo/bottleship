import { System } from '../../core/system';
import { isGameContentOnScreen } from './dialog-overlay';
import { getMenuItems, getMenuRevision, MENU_BAR_HEIGHT as MENU_HEIGHT, type MenuItem } from './menu';
import { getAbsoluteWindowPosition, isEffectivelyVisible, windows } from './shared-state';

const SEPARATOR_HEIGHT = 7;
const WM_COMMAND = 0x0111;
const WM_INITMENU = 0x0116;
const WM_INITMENUPOPUP = 0x0117;
const WM_MOUSEMOVE = 0x0200;
const WM_LBUTTONDOWN = 0x0201;
const WM_LBUTTONUP = 0x0202;
const WM_KEYDOWN = 0x0100;
const MFS_DISABLED = 3;
const MF_CHECKED = 8;
const MF_SEPARATOR = 0x0800;

interface Box {
    x: number;
    y: number;
    w: number;
    h: number;
}
interface Entry extends Box {
    item: MenuItem;
    trail: number[];
}
interface MenuLayout {
    hwnd: number;
    handle: number;
    bar: Box;
    levels: Entry[][];
}

// @transient(the menu surface is redrawn from the active window and serialized menu data)
let plane: OffscreenCanvas | null = null;
// @transient(open native menus are dismissed across restore)
let selection: { hwnd: number; trail: number[] } | null = null;
// @transient(the current set of drawn menu hit targets)
let layout: MenuLayout | null = null;
// @transient(cache key for the displayed menu pixels)
let lastKey = '';

function getOwner() {
    const hwnd = System.getInstance().windowManager.getActiveWindow()?.hwnd ?? 0;
    const owner = windows.get(hwnd);
    return owner?.hMenu && isEffectivelyVisible(owner) ? owner : undefined;
}

function contains(box: Box, x: number, y: number): boolean {
    return x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
}

function label(text: string): string {
    return text.split('\t', 1)[0].replace(/&&|&/g, mark => mark === '&&' ? '&' : '');
}

function buildLayout(ctx: OffscreenCanvasRenderingContext2D, owner: NonNullable<ReturnType<typeof getOwner>>): MenuLayout {
    const pos = getAbsoluteWindowPosition(owner);
    const bar: Box = { x: pos.x, y: Math.max(0, pos.y - MENU_HEIGHT), w: owner.width, h: MENU_HEIGHT };
    const handle = owner.hMenu!;
    let left = bar.x;
    const barEntries = getMenuItems(handle).map((item, index): Entry => {
        const width = Math.ceil(ctx.measureText(label(item.text)).width) + 18;
        const entry = { item, trail: [index], x: left, y: bar.y, w: width, h: MENU_HEIGHT };
        left += width;
        return entry;
    });
    const levels = [barEntries];
    const seen = new Set([handle]);
    for (const index of selection?.hwnd === owner.handle ? selection.trail : []) {
        const parent = levels.at(-1)?.[index];
        if (!parent?.item.hSubMenu || seen.has(parent.item.hSubMenu) || (parent.item.flags & MFS_DISABLED)) break;
        seen.add(parent.item.hSubMenu);
        const children = getMenuItems(parent.item.hSubMenu);
        const width = Math.max(100, ...children.map(item => Math.ceil(ctx.measureText(item.text.replace('\t', '    ')).width) + 34));
        const firstPopup = levels.length === 1;
        const height = children.reduce((sum, item) => sum + (item.flags & MF_SEPARATOR ? SEPARATOR_HEIGHT : MENU_HEIGHT), 0);
        const left = Math.max(0, Math.min(firstPopup ? parent.x : parent.x + parent.w, ctx.canvas.width - width));
        let top = Math.max(0, Math.min(firstPopup ? parent.y + parent.h : parent.y, ctx.canvas.height - height));
        levels.push(children.map((item, index) => {
            const h = item.flags & MF_SEPARATOR ? SEPARATOR_HEIGHT : MENU_HEIGHT;
            const entry = { item, trail: [...parent.trail, index], x: left, y: top, w: width, h };
            top += h;
            return entry;
        }));
    }
    return { hwnd: owner.handle, handle, levels, bar };
}

export function getGdiMenuLayer(width: number, height: number): { canvas: OffscreenCanvas | null; changed: boolean } {
    const owner = getOwner();
    if (!owner || !getMenuItems(owner.hMenu!).length) {
        const changed = layout !== null;
        layout = null;
        selection = null;
        lastKey = '';
        return { canvas: null, changed };
    }

    if (!plane || plane.width !== width || plane.height !== height) {
        plane = new OffscreenCanvas(width, height);
        lastKey = '';
    }
    const pos = getAbsoluteWindowPosition(owner);
    const trail = selection?.hwnd === owner.handle ? selection.trail.join('.') : '';
    const key = `${owner.handle}:${owner.hMenu}:${pos.x}:${pos.y}:${owner.width}:${getMenuRevision()}:${trail}`;
    if (key === lastKey) return { canvas: plane, changed: false };
    lastKey = key;
    const ctx = plane.getContext('2d')!;
    ctx.font = '12px Tahoma, "Liberation Sans", sans-serif';
    const next = buildLayout(ctx, owner);
    layout = next;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#d4d0c8';
    ctx.fillRect(next.bar.x, next.bar.y, next.bar.w, next.bar.h);
    ctx.textBaseline = 'middle';
    for (const [level, entries] of next.levels.entries()) {
        for (const entry of entries) {
            const { x, y, w, h, item } = entry;
            const selected = selection?.hwnd === next.hwnd && selection.trail[level] === entry.trail[level];
            ctx.fillStyle = selected ? '#0a246a' : '#d4d0c8';
            ctx.fillRect(x, y, w, h);
            if (item.flags & MF_SEPARATOR) {
                ctx.fillStyle = '#808080';
                ctx.fillRect(x + 4, y + 3, w - 8, 1);
                continue;
            }
            ctx.fillStyle = item.flags & MFS_DISABLED ? '#808080' : selected ? '#ffffff' : '#000000';
            ctx.fillText(label(item.text), x + (level ? 20 : 9), y + h / 2);
            if (level && (item.flags & MF_CHECKED)) ctx.fillText('✓', x + 5, y + h / 2);
            if (level && item.hSubMenu) ctx.fillText('›', x + w - 12, y + h / 2);
            const shortcut = item.text.split('\t')[1];
            if (level && shortcut) ctx.fillText(shortcut, x + w - 10 - ctx.measureText(shortcut).width, y + h / 2);
        }
    }
    return { canvas: plane, changed: true };
}

export function getGdiMenuMouseWindow(x: number, y: number): number {
    if (!layout || (!selection && !contains(layout.bar, x, y))) return 0;
    return layout.hwnd === getOwner()?.handle && !isGameContentOnScreen() ? layout.hwnd : 0;
}

export function handleGdiMenuMessage(message: number, wParam: number, x: number, y: number): boolean {
    if (!layout || !getGdiMenuMouseWindow(x, y)) return false;
    const system = System.getInstance();
    const active = layout;
    if (message === WM_KEYDOWN) {
        if (wParam !== 27 || !selection) return false;
        selection = null;
        return true;
    }

    const level = [...active.levels].reverse().find(entries => entries.some(entry => contains(entry, x, y)));
    const entry = level?.find(entry => contains(entry, x, y));
    const onMenu = !!entry || contains(active.bar, x, y);
    if (message === WM_LBUTTONDOWN) {
        if (selection || onMenu) return true;
        return false;
    }
    if (message === WM_MOUSEMOVE && (!selection || !onMenu)) return false;
    if (message !== WM_LBUTTONUP && message !== WM_MOUSEMOVE) return false;
    if (!selection && !onMenu) return false;

    if (!entry || entry.item.flags & (MFS_DISABLED | MF_SEPARATOR)) {
        if (!onMenu) selection = null;
        return true;
    }
    if (entry.item.hSubMenu) {
        const same = selection?.trail.length === entry.trail.length
            && entry.trail.every((index, i) => selection?.trail[i] === index);
        if (same && message === WM_MOUSEMOVE) return true;
        if (!selection) system.windowManager.postMessage(active.hwnd, WM_INITMENU, active.handle, 0);
        selection = same ? null : { hwnd: active.hwnd, trail: entry.trail };
        if (selection) system.windowManager.postMessage(active.hwnd, WM_INITMENUPOPUP, entry.item.hSubMenu, entry.trail.at(-1)!);
    } else if (message === WM_LBUTTONUP) {
        selection = null;
        system.windowManager.postMessage(active.hwnd, WM_COMMAND, entry.item.id & 0xFFFF, 0);
    }
    return true;
}
