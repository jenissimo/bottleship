/**
 * MP3 and Ogg Vorbis images as 16-bit PCM, for calls that hand the samples to the program. Sound
 * that is only played goes to the page encoded.
 */
import { probeAudio } from "@bottleship/formats/audio";
import { parseFrameHeader } from "@bottleship/formats/audio/mp3";
import { oggPackets, type OggPacket } from "@bottleship/formats/audio/ogg-packets";
import { VorbisPacketDecoder } from "@bottleship/formats/audio/vorbis-decoder";
import { BufferSource } from "@bottleship/formats/unpack/source";
import type { Mp3Decoder } from "./mp3-decoder";

/** A few frames of sound, and how much of the image is read behind them (0 to 1). */
export interface PcmPiece {
    samples: Int16Array;
    done: number;
}

export interface PcmSource {
    sampleRate: number;
    channels: number;
    pieces: Generator<PcmPiece, void>;
}

const PACKETS_PER_PIECE = 32;
const VORBIS_FRAMES_PER_PACKET = 8192;

function joined(parts: Int16Array[]): Int16Array {
    const samples = new Int16Array(parts.reduce((length, part) => length + part.length, 0));
    let at = 0;
    for (const part of parts) {
        samples.set(part, at);
        at += part.length;
    }
    return samples;
}

/** Null when `image` holds no MPEG Layer III stream. */
export function mp3ToPcm(decoder: Mp3Decoder, image: Uint8Array): PcmSource | null {
    const probe = probeAudio(new BufferSource(image));
    if (probe?.format !== "mp3" || probe.mpegLayer !== 3) return null;
    const { sampleRate, channels, dataStart, dataEnd } = probe;
    return { sampleRate, channels, pieces: mp3Pieces(decoder, image.subarray(0, dataEnd), dataStart, sampleRate, channels) };
}

function* mp3Pieces(
    decoder: Mp3Decoder, image: Uint8Array, start: number, sampleRate: number, channels: number,
): Generator<PcmPiece, void> {
    // Another stream may use the decoder between two pieces.
    const state = decoder.createState();
    for (let at = start; at + 4 <= image.length;) {
        const parts: Int16Array[] = [];
        decoder.loadState(state);
        while (parts.length < PACKETS_PER_PIECE && at + 4 <= image.length) {
            const header = parseFrameHeader(image, at);
            if (!header || header.layer !== 3 || header.sampleRate !== sampleRate || header.channels !== channels) {
                at++;
                continue;
            }
            if (at + header.frameSize > image.length) {
                at = image.length;
                break;
            }
            const frames = decoder.decode(image.subarray(at, at + header.frameSize), sampleRate, channels);
            at += header.frameSize;
            if (frames > 0) parts.push(decoder.samples.slice(0, frames * channels));
        }
        decoder.saveState(state);
        yield { samples: joined(parts), done: Math.min(1, at / image.length) };
    }
}

/** Null when `image` is no Ogg stream with Vorbis in it. */
export function vorbisToPcm(image: Uint8Array): PcmSource | null {
    const packets = oggPackets(image);
    if (packets.length < 3) return null;
    try {
        const decoder = new VorbisPacketDecoder(packets[0]!.data, packets[1]!.data, packets[2]!.data);
        const { sampleRate, channels } = decoder;
        return { sampleRate, channels, pieces: vorbisPieces(decoder, packets.slice(3)) };
    } catch {
        return null;
    }
}

function* vorbisPieces(decoder: VorbisPacketDecoder, packets: OggPacket[]): Generator<PcmPiece, void> {
    // The last page says where the sound ends: inside the frames of its last packet.
    const end = packets.reduce((last, { granule }) => granule >= 0 ? granule : last, -1);
    const { channels } = decoder, scratch = new Int16Array(VORBIS_FRAMES_PER_PACKET * channels);
    let left = end >= 0 ? end : Infinity;
    try {
        for (let at = 0; at < packets.length;) {
            const parts: Int16Array[] = [];
            for (const last = Math.min(packets.length, at + PACKETS_PER_PIECE); at < last; at++) {
                const frames = Math.min(left, decoder.decodeInto(packets[at]!.data, scratch, 0));
                left -= frames;
                parts.push(scratch.slice(0, frames * channels));
            }
            yield { samples: joined(parts), done: at / packets.length };
        }
    } finally {
        decoder.close();
    }
}
