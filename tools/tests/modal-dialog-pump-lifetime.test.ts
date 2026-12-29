/**
 * The modal-dialog pump is bound to the process that armed it.
 *
 * A pump dispatches through a suspended thunk frame that dies with its process,
 * but it re-arms itself from setTimeout, which does not. These tests pin the rule
 * that a pump armed against process A is inert after A is torn down — otherwise a
 * surviving pump fires into the next guest loaded into the same worker, where its
 * frame does not exist.
 */
import { describe, expect, test, afterAll, afterEach, beforeAll, beforeEach, spyOn } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
    activeDialogs,
    createPumpScheduler,
    hasWaitingModalPump,
    modalPumpThreadIds,
    resetDialogPumps,
} from '../../src/worker/modules/user32/modal-dialog-state';
import { finalizeWindowDestroy, registerRemovedTimerHook } from '../../src/worker/modules/user32/shared-state';
import { createDialogExports } from '../../src/worker/modules/user32/dialog';
import { createWindowExports } from '../../src/worker/modules/user32/window';
import { System } from '../../src/worker/core/system';
import { WindowManager } from '../../src/worker/runtime/windowing/window-manager';

const tick = (ms = 20) => new Promise<void>(r => setTimeout(r, ms));

// runDialog installs a stub process on the process-wide System. Put the previous one back:
// a later file that looks a COM object up by address would otherwise call
// `process.getCurrentMemory()` on this stub, which has none.
let savedProcess: unknown;
beforeAll(() => { savedProcess = System.getInstance().process; });
afterAll(() => {
    resetDialogPumps();
    (System.getInstance() as unknown as { process: unknown }).process = savedProcess;
});

describe('modal dialog pump lifetime', () => {
    beforeEach(() => resetDialogPumps());

    test('a step armed before teardown never runs after it', async () => {
        const pump = createPumpScheduler();
        let steps = 0;
        pump.schedule(() => { steps++; }, 0);

        resetDialogPumps(); // process A torn down / next bundle loaded

        await tick();
        expect(steps).toBe(0);
        expect(pump.isLive()).toBe(false);
    });

    test('an idle-yield step (the 8 ms poll) is cancelled by teardown', async () => {
        const pump = createPumpScheduler();
        let steps = 0;
        pump.schedule(() => { steps++; }, 8);

        resetDialogPumps();

        await tick(40);
        expect(steps).toBe(0);
    });

    test('a torn-down pump cannot re-arm itself', async () => {
        const pump = createPumpScheduler();
        let steps = 0;
        const step = () => { steps++; pump.schedule(step, 0); };
        pump.schedule(step, 0);

        await tick();
        expect(steps).toBeGreaterThan(0);
        const before = steps;

        resetDialogPumps();
        await tick();
        expect(steps).toBe(before);
    });

    test('a pump armed after teardown still runs', async () => {
        resetDialogPumps();
        const pump = createPumpScheduler();
        let steps = 0;
        pump.schedule(() => { steps++; }, 0);

        await tick();
        expect(steps).toBe(1);
        expect(pump.isLive()).toBe(true);
    });

    test('abandon() is terminal — no further step is ever armed', async () => {
        const pump = createPumpScheduler();
        let steps = 0;
        pump.abandon();
        pump.schedule(() => { steps++; }, 0);

        await tick();
        expect(steps).toBe(0);
        expect(pump.isLive()).toBe(false);
    });

    test('an armed step reads as a waiter blocked on messages; a running one does not', async () => {
        const pump = createPumpScheduler();
        let waitingDuringStep: boolean | undefined;
        pump.schedule(() => { waitingDuringStep = hasWaitingModalPump(); }, 0);
        expect(hasWaitingModalPump()).toBe(true);
        await tick();
        expect(waitingDuringStep).toBe(false);
        expect(hasWaitingModalPump()).toBe(false);

        pump.schedule(() => {}, 8);
        resetDialogPumps();
        expect(hasWaitingModalPump()).toBe(false);
    });

    test('the report names the threads that wait in a dialog', async () => {
        const outer = createPumpScheduler(1), inner = createPumpScheduler(1), other = createPumpScheduler(4);
        for (const pump of [outer, inner, other]) pump.schedule(() => {}, 0);
        expect(modalPumpThreadIds()).toEqual([1, 4]);
        await tick();
        expect(modalPumpThreadIds()).toEqual([]);
    });

    test('teardown clears the active-dialog registry', () => {
        activeDialogs.set(0x1234, { hwnd: 0x1234, dlgProc: 0x401000, result: 0, closed: false });
        resetDialogPumps();
        expect(activeDialogs.size).toBe(0);
    });
});

describe('modal dialog pump wiring', () => {
    const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf-8');
    const dialogSrc = read('../../src/worker/modules/user32/dialog.ts');

    test('the pump only re-arms through the lifetime-bound scheduler', () => {
        expect(dialogSrc).not.toMatch(/setTimeout\(\s*pumpStep/);
    });

    test('a step observing a dead process stops instead of re-arming', () => {
        const idx = dialogSrc.indexOf('const pumpStep = ()');
        expect(idx).toBeGreaterThan(0);
        const head = dialogSrc.slice(idx, idx + 400);
        expect(head).toContain('system.isExiting');
        expect(head).toContain('pumpScheduler.abandon()');
    });

    test('an idle modal pump keeps virtual time moving like a GetMessage waiter', () => {
        const systemSrc = read('../../src/worker/core/system.ts');
        expect(systemSrc).toMatch(/onHasMessageWaiters = \(\) => [^;]*hasWaitingModalPump\(\)/);
    });

    test('a user32 reset makes every armed pump inert', () => {
        const indexSrc = read('../../src/worker/modules/user32/index.ts');
        expect(indexSrc).toContain('resetDialogPumps()');
    });
});

/**
 * What a pump that cannot dispatch owes the guest.
 *
 * DialogBoxParam is SUSPENDED in a thunk frame for the dialog's whole life: the guest
 * thread sits at the spin loop and only the dialog's own teardown ever hands it a return
 * value. So "the pump gives up" is not a local decision — a pump that stops without
 * ending the dialog strands that thread for good, and with the registry entry gone
 * nothing can end it afterwards either.
 */
const FRAME_ID = 77;
const WM_INITDIALOG = 0x0110;

interface Invocation { wndProc: number; args: number[]; complete?: (ret: number) => number | null }

/** Drive DialogBoxIndirectParam with no template (400x300, no children) over a stub
 *  callback manager, so every x86 dispatch is a value this test chooses. */
function runDialog(dispatchAnswers: () => number, pendingMessages = 64) {
    const invocations: Invocation[] = [];
    const abandonedFrames: number[] = [];
    const system = System.getInstance();
    (system as unknown as { process: unknown }).process = {
        getModule: () => undefined,
        dispatcher: {
            callbackManager: {
                saveSuspendedThunkContext: () => FRAME_ID,
                abandonSuspendedFrame: (id: number) => { abandonedFrames.push(id); return true; },
                invokeCallback: (
                    wndProc: number, args: number[], _cleanup: number,
                    complete?: (ret: number) => number | null,
                ) => {
                    invocations.push({ wndProc, args, complete });
                    // WM_INITDIALOG must get through, or the pump never starts.
                    const isInit = args[1] === WM_INITDIALOG;
                    return { callbackId: isInit ? 0x1000 : dispatchAnswers() };
                },
            },
        },
    };

    const api = createDialogExports();
    const mem = new Uint8Array(0x1000);
    const result = api['DialogBoxIndirectParamA']!(
        { esp: 0x800, returnAddr: 0x401000 } as never, mem,
        [0x400000, 0 /* no template */, 0, 0x402000 /* dlgProc */, 0],
    ) as { suspendedForCallback?: boolean };

    const dialogHwnd = [...activeDialogs.keys()][0]!;
    // Something for the pump to deliver on every step; without a message it just polls.
    for (let i = 0; i < pendingMessages; i++) {
        system.windowManager.postMessage(dialogHwnd, 0x0400 /* WM_USER */, 0, 0);
    }
    // WM_INITDIALOG returns → initCompleteThunk arms the pump.
    invocations[0]!.complete!(0);
    return { result, invocations, abandonedFrames, dialogHwnd };
}

const pumpDispatches = (inv: Invocation[]): Invocation[] =>
    inv.filter((i) => i.args[1] !== WM_INITDIALOG);

/** Let each guest dispatch return, as the x86 side would, until `message` is dispatched. */
async function completeUntil(inv: Invocation[], message: number): Promise<void> {
    let completed = 1; // WM_INITDIALOG
    for (let i = 0; i < 50 && !inv.some(x => x.args[1] === message); i++) {
        await tick(10);
        while (completed < inv.length) inv[completed++]!.complete?.(0);
    }
}

describe('a modal pump that cannot dispatch', () => {
    let savedWindowManager: WindowManager;
    beforeEach(() => {
        resetDialogPumps();
        const system = System.getInstance();
        savedWindowManager = system.windowManager;
        system.windowManager = new WindowManager();
        // Dialog teardown needs the HWND finalizer installed by the window factory.
        createWindowExports();
    });

    afterEach(() => {
        // Some cases intentionally leave a live dialog with a pending WM_PAINT.
        for (const hwnd of activeDialogs.keys()) finalizeWindowDestroy(hwnd);
        resetDialogPumps();
        System.getInstance().windowManager = savedWindowManager;
    });

    test('a callbackId of 0 is retried, not taken as the end of the dialog', async () => {
        // The nesting limit refuses the dispatch and then unwinds — the dialog is alive
        // and the very next step gets through. Treating the first refusal as terminal
        // kills a healthy dialog (and, before this, stranded its caller).
        let refusals = 3;
        const { invocations, dialogHwnd } = runDialog(() => (refusals-- > 0 ? 0 : 0x2000));

        await tick(300);

        expect(pumpDispatches(invocations).length).toBeGreaterThan(3);
        expect(activeDialogs.has(dialogHwnd)).toBe(true);   // still a live dialog
    });

    test('every message the pump removes is reported, so an expired USER timer re-arms', async () => {
        const removed: number[] = [];
        registerRemovedTimerHook(msg => { removed.push(msg.message); });
        const { invocations, dialogHwnd } = runDialog(() => 0x2000, 0);
        System.getInstance().windowManager.postMessage(dialogHwnd, 0x0113, 10, 0);

        await completeUntil(invocations, 0x0113);

        expect(removed).toContain(0x0113);
    });

    test('a key the dialog manager does not claim is translated into WM_CHAR', async () => {
        const { invocations, dialogHwnd } = runDialog(() => 0x2000, 0);
        System.getInstance().windowManager.postMessage(dialogHwnd, 0x0100 /* WM_KEYDOWN */, 0x41, 0x1e0001);

        await completeUntil(invocations, 0x0102);

        const char = pumpDispatches(invocations).find(i => i.args[1] === 0x0102);
        expect(char?.args.slice(0, 4)).toEqual([dialogHwnd, 0x0102, 0x61, 0x1e0001]);
    });

    test('a WM_TIMER carrying a TIMERPROC calls the TIMERPROC, not the dialog procedure', async () => {
        const timerProc = 0x403000;
        const { invocations, dialogHwnd } = runDialog(() => 0x2000, 0);
        System.getInstance().windowManager.postMessage(dialogHwnd, 0x0113, 7, timerProc);

        await completeUntil(invocations, 0x0113);

        const timer = pumpDispatches(invocations).find(i => i.args[1] === 0x0113);
        expect(timer?.wndProc).toBe(timerProc);
        expect(timer?.args.slice(0, 3)).toEqual([dialogHwnd, 0x0113, 7]);
        expect(timer?.args[3]).not.toBe(timerProc); // dwTime, not the TIMERPROC
    });

    test("the pump retrieves only its own thread's messages, as DialogBox's GetMessage does", async () => {
        // A sibling thread's window (a launcher splash with its own GetMessage loop) is
        // served by that thread. The modal loop taking its messages ran them through the
        // dialog thread's frame and starved the sibling's loop.
        const DIALOG_THREAD = 1, SIBLING_THREAD = 2, SIBLING_HWND = 0x7777;
        const sched = System.getInstance().scheduler;
        const tid = spyOn(sched, 'getCurrentThreadId').mockReturnValue(DIALOG_THREAD);
        try {
            const { invocations, dialogHwnd } = runDialog(() => 0x2000, 0);
            const wm = System.getInstance().windowManager;
            wm.postMessage(SIBLING_HWND, 0x0409, 0, 0, 0, 0, SIBLING_THREAD);
            wm.postMessage(dialogHwnd, 0x0405, 0, 0, 0, 0, DIALOG_THREAD);

            await completeUntil(invocations, 0x0405);

            expect(pumpDispatches(invocations).some(i => i.args[1] === 0x0405)).toBe(true);
            expect(pumpDispatches(invocations).some(i => i.args[0] === SIBLING_HWND)).toBe(false);
            expect(wm.getMessage(SIBLING_THREAD)?.hwnd).toBe(SIBLING_HWND);
        } finally { tid.mockRestore(); }
    });

    test('a permanently refused dispatch ends the dialog and completes the frame', async () => {
        const { invocations, abandonedFrames, dialogHwnd } = runDialog(() => 0);

        await tick(500);

        // Bounded: it gives up, but only after the transient case has had its chances.
        expect(pumpDispatches(invocations).length).toBeGreaterThan(1);
        // And giving up ENDS the dialog: registry entry gone AND the suspended
        // DialogBoxParam frame released, rather than a guest thread parked forever.
        expect(activeDialogs.has(dialogHwnd)).toBe(false);
        expect(abandonedFrames).toEqual([FRAME_ID]);
        expect(System.getInstance().windowManager.getWindow(dialogHwnd)).toBeUndefined();
    });
});
