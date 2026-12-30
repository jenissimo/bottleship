/** Small silent media files for the tests of MCI. */

/** Constant-bitrate MPEG-1 Layer III, 128 kbit/s at 44.1 kHz: 417 bytes and 1152 samples a frame. */
export function silentMp3(frames: number): Uint8Array {
    const out = new Uint8Array(frames * 417);
    for (let i = 0; i < frames; i++) out.set([0xff, 0xfb, 0x90, 0x00], i * 417);
    return out;
}

/** A controller at the start and one after two seconds, 96 ticks to a quarter note unless `division` says otherwise. */
export function silentTune(division = 96): Uint8Array {
    return Uint8Array.of(
        0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, division >> 8, division & 0xff,
        0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 13, 0, 0xb0, 7, 0, 0x83, 0x00, 0xb0, 7, 1, 0, 0xff, 0x2f, 0x00,
    );
}

function chunk(tag: string, ...parts: Uint8Array[]): Uint8Array {
    const size = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(8 + size);
    out.set(new TextEncoder().encode(tag));
    new DataView(out.buffer).setUint32(4, size, true);
    let at = 8;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return out;
}

const list = (tag: string, ...parts: Uint8Array[]): Uint8Array => chunk("LIST", new TextEncoder().encode(tag), ...parts);

function words(size: number, values: Readonly<Record<number, number>>): Uint8Array {
    const out = new Uint8Array(size), view = new DataView(out.buffer);
    for (const [at, value] of Object.entries(values)) view.setUint32(Number(at), value, true);
    return out;
}

/** The headers of an AVI file with ten 24-bit frames a second. */
export function film(width: number, height: number, frames = 20, sound = false): Uint8Array {
    const video = words(56, { 20: 1, 24: 10, 32: frames });
    video.set(new TextEncoder().encode("vidsDIB "));
    const audio = words(56, { 20: 1, 24: 22050, 32: 44100 });
    audio.set(new TextEncoder().encode("auds"));
    return chunk("RIFF", new TextEncoder().encode("AVI "), list("hdrl",
        chunk("avih", words(56, { 0: 100_000, 16: frames, 24: sound ? 2 : 1, 32: width, 36: height })),
        list("strl", chunk("strh", video), chunk("strf", words(40, { 0: 40, 4: width, 8: height, 12: 1 | 24 << 16 }))),
        ...sound ? [list("strl", chunk("strh", audio), chunk("strf", words(16, { 0: 1 | 1 << 16, 4: 22050 })))] : [],
    ), list("movi"));
}
