/**
 * A 53-bit key over a run of 32-bit words, for caches that trust the key and never compare the
 * words themselves.
 *
 * Multiplication carries a difference upwards only. Round floats (0.25, 0.5, 2) differ in their top
 * bits alone, so a plain xor-multiply chain leaves the difference up there, where nine bits decide
 * whether two blocks look equal. Each step therefore folds the high half back down. A step is a
 * bijection of the lane and of the word, so blocks that differ in one word never share a key.
 */

export const CONTENT_LANE_1 = 0x811c9dc5 | 0;
export const CONTENT_LANE_2 = 0x9e3779b9 | 0;

export function mixContentLane1(lane: number, word: number): number {
    const h = Math.imul(lane ^ word, 0xcc9e2d51);
    return h ^ (h >>> 15);
}

export function mixContentLane2(lane: number, word: number): number {
    const h = (Math.imul(lane ^ word, 0x85ebca6b) + 0x9e3779b9) | 0;
    return h ^ (h >>> 13);
}

/** The two lanes as one number a Map or `===` handles exactly. */
export function contentKeyFromLanes(lane1: number, lane2: number): number {
    return (lane1 & 0x1fffff) * 0x100000000 + (lane2 >>> 0);
}

export function contentKeyOfWords(words: Uint32Array, count: number): number {
    let h1 = CONTENT_LANE_1, h2 = CONTENT_LANE_2 ^ count;
    for (let i = 0; i < count; i++) {
        const word = words[i]!;
        h1 = mixContentLane1(h1, word);
        h2 = mixContentLane2(h2, word);
    }
    return contentKeyFromLanes(h1, h2);
}

/** The key of a run already keyed, followed by words[from..to): the first part is not walked again. */
export function extendContentKey(key: number, words: Uint32Array, from: number, to: number): number {
    let h1 = mixContentLane1(CONTENT_LANE_1, (key / 0x100000000) | 0), h2 = mixContentLane2(CONTENT_LANE_2 ^ (to - from), key | 0);
    for (let i = from; i < to; i++) {
        const word = words[i]!;
        h1 = mixContentLane1(h1, word);
        h2 = mixContentLane2(h2, word);
    }
    return contentKeyFromLanes(h1, h2);
}
