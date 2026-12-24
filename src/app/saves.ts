import type { LastLoad } from "../worker/savestate/host";
import type { SlotInfo } from "../worker/savestate/slots";

export type SavesRpc = (cmd: string, args?: unknown[], opts?: { timeoutMs?: number }) => Promise<unknown>;

export const PLAYER_SLOTS = ["slot-1", "slot-2", "slot-3", "slot-4"] as const;

/** Big games take a while to store and check; giving up early would only lose the answer, not stop the worker. */
const SLOT_TIMEOUT_MS = 5 * 60 * 1000;

export interface SaveSlot {
  slot: string;
  label: string;
  saved: SlotInfo | null;
}

export interface Saves {
  storedBytes: number;
  slots: SaveSlot[];
}

export function slotLabel(slot: string): string {
  const index = (PLAYER_SLOTS as readonly string[]).indexOf(slot);
  return index < 0 ? slot : `Slot ${index + 1}`;
}

/** The player's slots in their order, then any other slot this game has (saved through the harness), so it can be deleted here. */
export async function readSaves(rpc: SavesRpc): Promise<Saves> {
  const { storedBytes, slots } = await rpc("savestateSlots", [{ pictures: true }]) as { storedBytes: number; slots: SlotInfo[] };
  const others = slots.map((s) => s.slot).filter((slot) => !(PLAYER_SLOTS as readonly string[]).includes(slot));
  return {
    storedBytes,
    slots: [...PLAYER_SLOTS, ...others].map((slot) => ({
      slot, label: slotLabel(slot), saved: slots.find((s) => s.slot === slot) ?? null,
    })),
  };
}

export async function saveGame(rpc: SavesRpc, slot: string): Promise<void> {
  await rpc("savestateSave", [slot, { picture: true }], { timeoutMs: SLOT_TIMEOUT_MS });
}

export async function deleteSave(rpc: SavesRpc, slot: string): Promise<void> {
  await rpc("savestateDelete", [slot], { timeoutMs: SLOT_TIMEOUT_MS });
}

const SLOT_EMPTY = "This slot is empty.";
export const DOES_NOT_FIT = "Made with a different version of the emulator, the game or its settings.";

/**
 * Loading restarts the page, which ends the running game. So whether the slot fits is asked
 * again here, and its data is checked, while refusing still costs the player nothing.
 */
export async function requestLoad(rpc: SavesRpc, slot: string): Promise<void> {
  const { slots } = await rpc("savestateSlots") as { slots: SlotInfo[] };
  const saved = slots.find((s) => s.slot === slot);
  if (!saved) throw new Error(SLOT_EMPTY);
  if (!saved.compatible) throw new Error(DOES_NOT_FIT);
  await rpc("savestateLoadOnNextBoot", [slot], { timeoutMs: SLOT_TIMEOUT_MS });
}

export function explainSaveError(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^savestate: /, "");
  if (message.startsWith("disabled")) return "Savestates were switched on after this game started. Reload the page to use them.";
  if (message.startsWith("the session is paused away from a safe point")) return "The game cannot be saved at the point it is paused at. Resume it, then save again.";
  if (/^slot \S+ is empty$/.test(message)) return SLOT_EMPTY;
  if (message.includes(" is damaged (")) return "The saved data is damaged.";
  return message;
}

/** What to tell the player about a load they asked for, once the game is on screen again. Null when it worked. */
export function explainLoad(outcome: LastLoad | null): string | null {
  switch (outcome?.kind) {
    case "refused": return `The save was not loaded, the game started normally. ${explainSaveError(outcome.error)}`;
    case "expired": return "The save was not loaded because the game was opened too late. Load it again.";
    case "needs-fresh-worker": return "The save was not loaded yet. Reload the page to load it.";
    default: return null;
  }
}

const LOAD_REQUESTED_KEY = "bs_savestate_load";

/** Remembered in the tab, so the page after the reload knows that a player is waiting for this load. */
export function markLoadRequested(slot: string): void {
  try { sessionStorage.setItem(LOAD_REQUESTED_KEY, slot); } catch { /* the load itself does not need it */ }
}

export function takeLoadRequested(): string | null {
  try {
    const slot = sessionStorage.getItem(LOAD_REQUESTED_KEY);
    sessionStorage.removeItem(LOAD_REQUESTED_KEY);
    return slot;
  } catch { return null; }
}
