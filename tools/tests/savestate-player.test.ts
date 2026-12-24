import { afterEach, describe, expect, test } from "bun:test";
import {
    DOES_NOT_FIT, explainLoad, explainSaveError, readSaves, requestLoad, saveGame, slotLabel, type SavesRpc,
} from "../../src/app/saves";
import { DEFAULT_UI_SETTINGS, loadUiSettings, UI_SETTINGS_STORAGE_KEY } from "../../src/ui-settings";
import { pictureOrNothing } from "../../src/worker/savestate/picture";
import type { SlotInfo } from "../../src/worker/savestate/slots";

const saved = (slot: string, compatible = true): SlotInfo =>
    ({ slot, createdAt: 1, bytes: 2, chunkBytes: 3, compatible, reasons: compatible ? [] : ["buildSha differs"] });

function worker(slots: SlotInfo[]): { rpc: SavesRpc; calls: string[] } {
    const calls: string[] = [];
    return {
        calls,
        rpc: async (cmd) => {
            calls.push(cmd);
            return cmd === "savestateSlots" ? { gameId: "g", game: "g", storedBytes: 7, slots } : undefined;
        },
    };
}

describe("the player's save slots", () => {
    test("empty slots are listed too, and a slot saved under another name stays reachable", async () => {
        const { storedBytes, slots } = await readSaves(worker([saved("quick"), saved("slot-2")]).rpc);
        expect(storedBytes).toBe(7);
        expect(slots.map(s => [s.label, s.saved?.slot ?? null])).toEqual([
            ["Slot 1", null], ["Slot 2", "slot-2"], ["Slot 3", null], ["Slot 4", null], ["quick", "quick"],
        ]);
        expect(slotLabel("slot-4")).toBe("Slot 4");
    });

    test("a load is requested only for a slot that exists and fits", async () => {
        const empty = worker([]);
        await expect(requestLoad(empty.rpc, "slot-1")).rejects.toThrow("This slot is empty.");
        expect(empty.calls).toEqual(["savestateSlots"]);

        const other = worker([saved("slot-1", false)]);
        await expect(requestLoad(other.rpc, "slot-1")).rejects.toThrow(DOES_NOT_FIT);
        expect(other.calls).toEqual(["savestateSlots"]);

        const fits = worker([saved("slot-1")]);
        await requestLoad(fits.rpc, "slot-1");
        expect(fits.calls).toEqual(["savestateSlots", "savestateLoadOnNextBoot"]);
    });

    test("a refused save reaches the caller", async () => {
        const rpc: SavesRpc = async () => { throw new Error("savestate: a video is playing"); };
        await expect(saveGame(rpc, "slot-1")).rejects.toThrow("a video is playing");
    });

    test("errors a player can act on say how, the others keep their reason", () => {
        expect(explainSaveError(new Error("savestate: disabled (set the worker flag __savestates before loading the game)"))).toContain("Reload the page");
        expect(explainSaveError(new Error("savestate: the session is paused away from a safe point: x (y)"))).toContain("Resume it");
        expect(explainSaveError(new Error("savestate: a video is playing"))).toBe("a video is playing");
        expect(explainSaveError(new Error("savestate: slot slot-1 is damaged (chunk ab is corrupt)"))).toBe("The saved data is damaged.");
    });

    test("only a load that did not happen is reported", () => {
        expect(explainLoad(null)).toBeNull();
        expect(explainLoad({ kind: "none" })).toBeNull();
        expect(explainLoad({ kind: "restored", name: "slot-1", ms: 1, overlayChanged: false })).toBeNull();
        expect(explainLoad({ kind: "refused", error: "savestate: slot slot-1 is empty" })).toContain("This slot is empty.");
        expect(explainLoad({ kind: "expired", slot: "slot-1" })).not.toBeNull();
        expect(explainLoad({ kind: "needs-fresh-worker", slot: "slot-1" })).not.toBeNull();
    });
});

describe("the savestates option", () => {
    const g = globalThis as Record<string, unknown>;
    const before = { window: g.window, localStorage: g.localStorage };
    const stored = (value: string | null) => {
        g.window = globalThis;
        g.localStorage = { getItem: (key: string) => key === UI_SETTINGS_STORAGE_KEY ? value : null };
    };
    afterEach(() => {
        for (const [name, value] of Object.entries(before)) {
            if (value === undefined) delete g[name];
            else g[name] = value;
        }
    });

    test("is off unless it was switched on", () => {
        expect(DEFAULT_UI_SETTINGS.savestates).toBe(false);
        stored(null);
        expect(loadUiSettings().savestates).toBe(false);
        stored(JSON.stringify({ integerScaling: true }));
        expect(loadUiSettings().savestates).toBe(false);
        stored(JSON.stringify({ savestates: true }));
        expect(loadUiSettings().savestates).toBe(true);
    });
});

describe("the picture of a slot", () => {
    test("a picture that fails, is missing or never comes does not stop the save", async () => {
        const skipped: string[] = [];
        const take = (picture: () => Promise<string | null>, timeoutMs?: number) => pictureOrNothing(picture, why => skipped.push(why), timeoutMs);
        expect(await take(async () => "data:,x")).toBe("data:,x");
        expect(await take(async () => null)).toBeUndefined();
        expect(skipped).toEqual([]);
        expect(await take(async () => { throw new Error("device lost"); })).toBeUndefined();
        expect(await take(() => new Promise(() => undefined), 0)).toBeUndefined();
        expect(skipped).toEqual(["device lost", "no picture after 0 ms"]);
    });
});
