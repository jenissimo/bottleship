/** Volume sets, the same for RAR4 and RAR5: every volume has its own headers, and a file that
 * does not fit continues in the next one. */
import { JoinedSource, type RandomAccessSource } from '../unpack/source';
import { RarError } from './errors';

export interface VolumeEntry {
    name: string;
    /** Absolute offset of the packed bytes in the volume, and how many of them it holds. */
    dataOffset: number;
    packedSize: number;
    /** Continues from the previous volume / continues into the next one. */
    splitBefore: boolean;
    splitAfter: boolean;
}

export interface Volume<E extends VolumeEntry> {
    source: RandomAccessSource;
    entries: E[];
    /** Counted from 0, when the headers state it. */
    volumeNumber: number | null;
    /** The end header says that another volume follows. */
    moreVolumes: boolean;
}

/** `packed` holds the packed bytes of all parts. */
export type JoinedFile<E extends VolumeEntry> = E & { packed: RandomAccessSource };

/** A split file is described by its last header, the only one with the checksum of the whole file. */
export function joinVolumes<E extends VolumeEntry>(volumes: Volume<E>[]): JoinedFile<E>[] {
    const files: JoinedFile<E>[] = [];
    let parts: ConstructorParameters<typeof JoinedSource>[0] = [], open: string | null = null;
    volumes.forEach((volume, index) => {
        if (volume.volumeNumber !== null && volume.volumeNumber !== index) {
            throw new RarError(`expected volume ${index + 1} of the set, found volume ${volume.volumeNumber + 1}`);
        }
        for (const entry of volume.entries) {
            if (open !== (entry.splitBefore ? entry.name : null)) {
                throw new RarError(`"${open ?? entry.name}": volume ${index + 1} does not continue the one before it`);
            }
            parts.push({ source: volume.source, offset: entry.dataOffset, length: entry.packedSize });
            open = entry.splitAfter ? entry.name : null;
            if (open !== null) continue;
            const packed = new JoinedSource(parts);
            files.push({ ...entry, packedSize: packed.size, packed });
            parts = [];
        }
    });
    if (open !== null || volumes.at(-1)?.moreVolumes) throw new RarError(`volume ${volumes.length + 1} of the set is missing`);
    return files;
}

/** Name of the volume that is `index` places after the first one: `a.part1.rar` and `a-1.bin`
 * count up, `a.rar` goes on with `a.r00`. */
export function volumeName(firstVolume: string, index: number): string | null {
    const counted = /^(.*(?:\.part(?=\d+\.rar$)|-(?=\d+\.bin$)))(\d+)(\.\w+)$/i.exec(firstVolume);
    if (counted) {
        const digits = counted[2]!;
        return counted[1]! + String(Number(digits) + index).padStart(digits.length, '0') + counted[3]!;
    }
    if (!/\.rar$/i.test(firstVolume)) return null;
    // .r00 to .r99, then .s00.
    const letter = String.fromCharCode('r'.charCodeAt(0) + Math.floor((index - 1) / 100));
    return firstVolume.slice(0, -3) + letter + String((index - 1) % 100).padStart(2, '0');
}
