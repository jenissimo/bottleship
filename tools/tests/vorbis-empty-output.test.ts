import { expect, test } from "bun:test";
import { decodeOggVorbis } from "../../src/worker/core/audio/vorbis-decode";
import { preserveGlobals } from "./helpers/scoped-globals";

preserveGlobals("AudioDecoder", "EncodedAudioChunk");

test("empty Vorbis output is closed without copying and the next samples survive", async () => {
    const ogg = new Uint8Array(50);
    ogg.set([79, 103, 103, 83, 0, 0, 2]);
    ogg.set([4, 16, 1, 1, 1, 1], 26);
    ogg.set([1, 68, 172], 42);
    const closed: number[] = [];
    const copied: number[] = [];
    class Decoder {
        state = "configured";
        constructor(private callbacks: { output(data: unknown): void }) {}
        configure() {}
        decode() {
            for (const numberOfFrames of [0, 2, 0]) {
                this.callbacks.output({
                    numberOfFrames,
                    copyTo(dest: Float32Array) {
                        copied.push(numberOfFrames);
                        if (!numberOfFrames) throw new RangeError("frame offset outside empty output");
                        dest.set([0.25, -0.5]);
                    },
                    close() { closed.push(numberOfFrames); },
                });
            }
        }
        async flush() {}
    }
    Object.assign(globalThis, { AudioDecoder: Decoder, EncodedAudioChunk: class {} });
    const samples = await decodeOggVorbis(ogg);
    expect(copied).toEqual([2]);
    expect(closed).toEqual([0, 2, 0]);
    expect(samples).toEqual(new Int16Array([8192, -16383]));
});
