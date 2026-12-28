/**
 * What a game really put into the mix, per audio API and per named sound.
 *
 * The page owns the names; the audio thread owns the numbers. Every counter is written by
 * the processor that mixes (or, for a media element, taps) the samples, so a Play call the
 * mixer never reached, or one that mixed silence, does not count as a sound that was heard.
 * Both sides share one table, so the numbers outlive the source, the guest and its worker.
 */

export const SOUND_APIS = [
    "DirectSound", "DirectMusic", "waveOut", "PlaySound", "MIDI", "MCI", "CD audio", "BASS",
    "Miles sample", "Miles stream", "Galaxy", "OpenAL", "XAudio2", "DirectShow", "ACM",
    "Bink", "Smacker", "MCI video", "DirectShow video", "DirectDraw stream", "AVI file",
    "Animation control", "LG video", "unknown",
] as const;
export type SoundApi = typeof SOUND_APIS[number];

/** Which guest-facing API a sound came through, and the file it was read from if known. */
export interface SoundOrigin {
    api: SoundApi;
    name?: string;
}

/** Page flag that arms the ledger before the first sound of the next page load. */
export const SOUND_LEDGER_KEY = "bs_sound_ledger";

// ─── Shared table ────────────────────────────────────────────────────────────

const ROW_STARTS = 0;
const ROW_HEARD_STARTS = 1;
const ROW_HEARD_FRAMES = 2;
const ROW_PEAK = 3;
/** Sum over the audible blocks of the squared signal, averaged over the channels. */
const ROW_ENERGY = 4;
/** Audio time of the last audible block, so that overlapping sources count it once. */
const ROW_HEARD_AT = 5;
const ROW_RUN_FRAMES = 6;
const ROW_FIELDS = 8;
const MAX_ROWS = 4096;
/** The whole mix, written by the master stage. */
export const OUTPUT_ROW = 0;

/** -60 dBFS. A block below it is silence for this purpose. */
const AUDIBLE = 0.001;

export function countStart(table: Float64Array, row: number): void {
    table[row * ROW_FIELDS + ROW_STARTS] += 1;
}

export function countHeardStart(table: Float64Array, row: number): void {
    table[row * ROW_FIELDS + ROW_HEARD_STARTS] += 1;
}

export function countRun(table: Float64Array, row: number, frames: number): void {
    table[row * ROW_FIELDS + ROW_RUN_FRAMES] += frames;
}

/**
 * Adds one block to `row`: `now`, or what `now` holds beyond `before`. True when it was
 * audible. The test is the swing inside the block, not the level: an 8-bit ring full of
 * zeros is a constant -1, which nobody hears.
 */
export function meterBlock(
    table: Float64Array, row: number, now: Float32Array[], before: Float32Array[] | null, time: number,
): boolean {
    let swing = 0, peak = 0, energy = 0;
    const frames = now.length > 0 ? now[0]!.length : 0;
    for (let ch = 0; ch < now.length; ch++) {
        const samples = now[ch]!, base = before ? before[ch]! : null;
        let min = Infinity, max = -Infinity, sum = 0, squares = 0;
        for (let i = 0; i < frames; i++) {
            const x = base ? samples[i]! - base[i]! : samples[i]!;
            if (x < min) min = x;
            if (x > max) max = x;
            sum += x;
            squares += x * x;
        }
        swing = Math.max(swing, (max - min) / 2);
        peak = Math.max(peak, max, -min);
        energy += (squares - (sum * sum) / frames) / now.length;
    }
    if (!(swing > AUDIBLE)) return false;
    const at = row * ROW_FIELDS;
    if (peak > table[at + ROW_PEAK]!) table[at + ROW_PEAK] = peak;
    table[at + ROW_ENERGY] += energy;
    if (table[at + ROW_HEARD_AT] !== time) {
        table[at + ROW_HEARD_AT] = time;
        table[at + ROW_HEARD_FRAMES] += frames;
    }
    return true;
}

// ─── Page side ───────────────────────────────────────────────────────────────

export interface SoundCounts {
    /** Rings and encoded files the emulator handed to the mixer. */
    sources: number;
    /** Times one of them began to play. */
    starts: number;
    /** Starts that put an audible signal into the mix. */
    heard: number;
    /** Time with an audible signal. Overlapping sounds of one row count once. */
    heardMs: number;
    /** Thousandths of full scale; above 1000 the limiter had to work. */
    peakMilli: number;
    /** RMS over the audible time, in thousandths of full scale. */
    rmsMilli: number;
}

export interface SoundFailure {
    api: SoundApi;
    name: string;
    reason: string;
    count: number;
}

export interface SoundRecord {
    /** Audio time the output stage has processed. 0 means nothing was measured. */
    measuredMs: number;
    contextState: string;
    volume: number;
    muted: boolean;
    output: Pick<SoundCounts, "heardMs" | "peakMilli" | "rmsMilli">;
    apis: ({ api: SoundApi } & SoundCounts)[];
    /** The rows whose file name is known. */
    sounds: ({ api: SoundApi; name: string } & SoundCounts)[];
    failures: SoundFailure[];
    /** Sounds that no longer fitted the table and share their API's unnamed row. */
    unlisted: number;
}

interface Row {
    api: SoundApi;
    name: string;
    sources: number;
    /** Media elements start outside the audio thread. */
    elementStarts: number;
}

export class SoundLedger {
    readonly sab = new SharedArrayBuffer(MAX_ROWS * ROW_FIELDS * Float64Array.BYTES_PER_ELEMENT);
    private readonly table = new Float64Array(this.sab);
    /** Index = row of the table; OUTPUT_ROW has no origin. */
    private readonly rows: (Row | null)[] = [null];
    private readonly rowByKey = new Map<string, number>();
    private readonly failures = new Map<string, SoundFailure>();
    private unlisted = 0;

    /** `maxRows` leaves room for the unnamed row of every API. */
    constructor(private readonly maxRows = MAX_ROWS - SOUND_APIS.length) {}

    rowOf(origin: SoundOrigin): number {
        const name = displayName(origin.name);
        const key = `${origin.api}|${name.toLowerCase()}`;
        const known = this.rowByKey.get(key);
        if (known !== undefined) return known;
        if (name && this.rows.length >= this.maxRows) {
            this.unlisted++;
            return this.rowOf({ api: origin.api });
        }
        const row = this.rows.push({ api: origin.api, name, sources: 0, elementStarts: 0 }) - 1;
        this.rowByKey.set(key, row);
        return row;
    }

    /** Counts one ring or file handed to the mixer; the row its samples belong to. */
    addSource(origin: SoundOrigin): number {
        const row = this.rowOf(origin);
        this.rows[row]!.sources++;
        return row;
    }

    elementStarted(origin: SoundOrigin): void {
        this.rows[this.rowOf(origin)]!.elementStarts++;
    }

    addFailure(origin: SoundOrigin, reason: string): void {
        const name = displayName(origin.name);
        const key = `${origin.api}|${name.toLowerCase()}|${reason}`;
        const known = this.failures.get(key);
        if (known) known.count++;
        else this.failures.set(key, { api: origin.api, name, reason, count: 1 });
    }

    read(context: { sampleRate: number; state: string } | null, volume: number, muted: boolean): SoundRecord {
        const msPerFrame = context ? 1000 / context.sampleRate : 0;
        const apis = new Map<SoundApi, Totals>();
        const sounds: SoundRecord["sounds"] = [];
        for (let i = 1; i < this.rows.length; i++) {
            const row = this.rows[i]!;
            const totals = this.totals(i, row);
            const sum = apis.get(row.api);
            if (sum) addTotals(sum, totals);
            else apis.set(row.api, { ...totals });
            if (row.name) sounds.push({ api: row.api, name: row.name, ...counts(totals, msPerFrame) });
        }
        const { heardMs, peakMilli, rmsMilli } = counts(this.totals(OUTPUT_ROW, null), msPerFrame);
        return {
            measuredMs: Math.round(this.table[OUTPUT_ROW * ROW_FIELDS + ROW_RUN_FRAMES]! * msPerFrame),
            contextState: context?.state ?? "never created",
            volume,
            muted,
            output: { heardMs, peakMilli, rmsMilli },
            apis: [...apis].map(([api, totals]) => ({ api, ...counts(totals, msPerFrame) })),
            sounds,
            failures: [...this.failures.values()].map((failure) => ({ ...failure })),
            unlisted: this.unlisted,
        };
    }

    private totals(row: number, known: Row | null): Totals {
        const at = row * ROW_FIELDS;
        return {
            sources: known?.sources ?? 0,
            starts: this.table[at + ROW_STARTS]! + (known?.elementStarts ?? 0),
            heard: this.table[at + ROW_HEARD_STARTS]!,
            heardFrames: this.table[at + ROW_HEARD_FRAMES]!,
            peak: this.table[at + ROW_PEAK]!,
            energy: this.table[at + ROW_ENERGY]!,
        };
    }
}

interface Totals {
    sources: number;
    starts: number;
    heard: number;
    heardFrames: number;
    peak: number;
    energy: number;
}

function addTotals(sum: Totals, more: Totals): void {
    sum.sources += more.sources;
    sum.starts += more.starts;
    sum.heard += more.heard;
    sum.heardFrames += more.heardFrames;
    sum.peak = Math.max(sum.peak, more.peak);
    sum.energy += more.energy;
}

function counts(totals: Totals, msPerFrame: number): SoundCounts {
    return {
        sources: totals.sources,
        starts: totals.starts,
        heard: totals.heard,
        heardMs: Math.round(totals.heardFrames * msPerFrame),
        peakMilli: Math.round(totals.peak * 1000),
        rmsMilli: totals.heardFrames > 0 ? Math.round(Math.sqrt(totals.energy / totals.heardFrames) * 1000) : 0,
    };
}

function displayName(name: string | undefined): string {
    return (name ?? "").replace(/\//g, "\\");
}
