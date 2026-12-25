/** Random-access byte source for Inno parsing (environment-agnostic). */

export interface RandomAccessSource {
    readonly size: number;
    readRangeSync(start: number, end: number): Uint8Array;
}

/** In-memory source — mirrors @bottleship/formats/zip BufferSource. */
export class BufferSource implements RandomAccessSource {
    readonly size: number;

    constructor(private readonly data: Uint8Array) {
        this.size = data.byteLength;
    }

    readRangeSync(start: number, end: number): Uint8Array {
        const clampedStart = Math.max(0, Math.min(start, this.size));
        const clampedEnd = Math.max(clampedStart, Math.min(end, this.size));
        return this.data.subarray(clampedStart, clampedEnd);
    }
}

/** Ranges of other sources read as one, such as a file cut up by archive volumes. */
export class JoinedSource implements RandomAccessSource {
    readonly size: number;

    constructor(private readonly ranges: { source: RandomAccessSource; offset: number; length: number }[]) {
        this.size = ranges.reduce((sum, range) => sum + range.length, 0);
    }

    readRangeSync(start: number, end: number): Uint8Array {
        const chunks: Uint8Array[] = [];
        let base = 0, total = 0;
        for (const { source, offset, length } of this.ranges) {
            const from = Math.max(0, start - base), to = Math.min(length, end - base);
            if (from < to) {
                const chunk = source.readRangeSync(offset + from, offset + to);
                chunks.push(chunk);
                total += chunk.length;
            }
            base += length;
        }
        if (chunks.length === 1) return chunks[0]!;
        const out = new Uint8Array(total);
        let at = 0;
        for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
        return out;
    }
}

/** Receives one extracted file. */
export interface ExtractSink {
    begin(relPath: string, size: number): void;
    /** `bytes` is valid only for the duration of this call — implementations must copy if retained. */
    data(bytes: Uint8Array): void;
    end(checksumOk: boolean): void;
}

/**
 * A sub-range of a larger buffer addressed from zero — an image embedded at some
 * offset in a bigger one (a WAV sitting in guest memory, a resource inside a PE)
 * without copying it out first.
 */
export class WindowSource implements RandomAccessSource {
    readonly size: number;

    constructor(
        private readonly data: Uint8Array,
        private readonly base: number,
        length: number,
    ) {
        const start = Math.max(0, Math.min(base, data.length));
        this.base = start;
        this.size = Math.max(0, Math.min(length, data.length - start));
    }

    readRangeSync(start: number, end: number): Uint8Array {
        const from = Math.max(0, Math.min(start, this.size));
        const to = Math.max(from, Math.min(end, this.size));
        return this.data.subarray(this.base + from, this.base + to);
    }
}
