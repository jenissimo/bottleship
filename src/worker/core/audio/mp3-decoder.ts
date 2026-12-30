interface Mp3Exports extends WebAssembly.Exports {
    memory: WebAssembly.Memory;
    mp3_state(): number;
    mp3_state_size(): number;
    mp3_input(): number;
    mp3_output(): number;
    mp3_decode(bytes: number, sampleRate: number, channels: number): number;
}

/** One scratch decoder per worker. Each ACM stream owns its bit reservoir and synthesis history. */
export class Mp3Decoder {
    private readonly state: Uint8Array;
    private readonly input: Uint8Array;
    readonly samples: Int16Array;

    constructor(private readonly wasm: Mp3Exports) {
        const memory = wasm.memory.buffer;
        this.state = new Uint8Array(memory, wasm.mp3_state(), wasm.mp3_state_size());
        this.input = new Uint8Array(memory, wasm.mp3_input(), 4096);
        this.samples = new Int16Array(memory, wasm.mp3_output(), 1152 * 2);
    }

    createState(): Uint8Array {
        return new Uint8Array(this.state.length);
    }

    loadState(saved: Uint8Array): void {
        this.state.set(saved);
    }

    saveState(saved: Uint8Array): void {
        saved.set(this.state);
    }

    /** Source has already been checked as exactly one complete MPEG Layer III frame. */
    decode(frame: Uint8Array, sampleRate: number, channels: number): number {
        if (frame.byteLength > this.input.byteLength) return -1;
        this.input.set(frame);
        return this.wasm.mp3_decode(frame.byteLength, sampleRate, channels);
    }
}

// @transient(shared codec Wasm with no session state between synchronous conversions)
let codec: Promise<Mp3Decoder> | undefined;
// @transient(the same codec, once it is there)
let loaded: Mp3Decoder | null = null;

/** For callers that cannot wait: null until a `loadMp3Decoder` has finished. */
export function loadedMp3Decoder(): Mp3Decoder | null {
    return loaded;
}

export function loadMp3Decoder(): Promise<Mp3Decoder> {
    codec ??= fetch("/mp3-decoder.wasm")
        .then(response => {
            if (!response.ok) throw new Error("MP3 decoder HTTP " + response.status);
            return response.arrayBuffer();
        })
        .then(bytes => WebAssembly.instantiate(bytes))
        .then(({ instance }) => loaded = new Mp3Decoder(instance.exports as Mp3Exports))
        .catch(error => {
            codec = undefined;
            throw error;
        });
    return codec;
}
