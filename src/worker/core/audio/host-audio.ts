/**
 * How the worker hands sound to the page.
 *
 * Every module goes through here, and every sound names the guest API it came through and,
 * where one is known, its file. The page's sound ledger (src/audio/sound-ledger.ts) counts by
 * that origin, so a sound posted around this module would be counted for no API.
 */
import type { AudioPlayEncodedPayload } from "../../../audio/audio-engine";
import type { SoundOrigin } from "../../../audio/sound-ledger";

export type { SoundOrigin };

export function registerHostRing(id: number, sab: SharedArrayBuffer, origin: SoundOrigin): void {
    post({ type: "audio_register", payload: { id, sab, origin } });
}

export function unregisterHostRing(id: number): void {
    post({ type: "audio_unregister", payload: { id } });
}

/** Transfers `payload.data`: the caller must not touch it afterwards. */
export function playHostEncoded(payload: AudioPlayEncodedPayload & { origin: SoundOrigin }): void {
    post({ type: "audio_play_encoded", payload }, [payload.data.buffer as ArrayBuffer]);
}

/** An already registered ring carries this sound from now on. */
export function setHostRingOrigin(id: number, origin: SoundOrigin): void {
    post({ type: "audio_origin", payload: { id, origin } });
}

/** A sound the guest asked for will not be played because it could not be opened or decoded. */
export function reportSoundFailure(origin: SoundOrigin, reason: unknown): void {
    post({ type: "audio_failure", payload: { origin, reason: reason instanceof Error ? reason.message : String(reason) } });
}

function post(message: { type: string; payload: unknown }, transfer?: Transferable[]): void {
    const host = self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void };
    if (transfer) host.postMessage(message, transfer);
    else host.postMessage(message);
}
