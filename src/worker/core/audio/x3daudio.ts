/**
 * X3DAudio: how loud a source at some place is in each speaker, and what filters, reverb and
 * pitch it gets. Pure mathematics; the rules and constants are measured against
 * X3DAudio1_7.dll (tools/tests/fixtures/x3daudio-native.json).
 *
 * Coordinates are left-handed: x is to the right, y up and z to the front.
 */

export const X3DAUDIO_CALCULATE_MATRIX = 0x1;
export const X3DAUDIO_CALCULATE_DELAY = 0x2;
export const X3DAUDIO_CALCULATE_LPF_DIRECT = 0x4;
export const X3DAUDIO_CALCULATE_LPF_REVERB = 0x8;
export const X3DAUDIO_CALCULATE_REVERB = 0x10;
export const X3DAUDIO_CALCULATE_DOPPLER = 0x20;
export const X3DAUDIO_CALCULATE_EMITTER_ANGLE = 0x40;
export const X3DAUDIO_CALCULATE_ZEROCENTER = 0x10000;
export const X3DAUDIO_CALCULATE_REDIRECT_TO_LFE = 0x20000;

/** A listener or an emitter: front, top, position and velocity, 3 floats each. */
export interface X3DBody {
    readonly vectors: Float32Array;
    /** X3DAUDIO_CONE, 8 floats, if `hasCone`. */
    readonly cone: Float32Array;
    hasCone: boolean;
}
const FRONT = 0, TOP = 3, POSITION = 6, VELOCITY = 9;

/** Pairs of normalized distance and value; no points stand for the default curve. */
export interface X3DCurve { points: Float32Array; count: number }

export interface X3DEmitter extends X3DBody {
    innerRadius: number;
    innerRadiusAngle: number;
    channelCount: number;
    channelRadius: number;
    channelAzimuths: Float32Array;
    volume: X3DCurve;
    lfe: X3DCurve;
    lpfDirect: X3DCurve;
    lpfReverb: X3DCurve;
    reverb: X3DCurve;
    curveDistanceScaler: number;
    dopplerScaler: number;
}

export interface X3DSettings {
    /** One row of `channelCount` values for each speaker. */
    matrix: Float32Array;
    readonly delay: Float32Array;
    lpfDirect: number;
    lpfReverb: number;
    reverb: number;
    doppler: number;
    emitterToListenerAngle: number;
    distance: number;
    emitterVelocity: number;
    listenerVelocity: number;
}

/** X3DAUDIO_2PI. As an azimuth it marks the low-frequency channel of an emitter. */
const FULL_TURN = Math.fround(2 * Math.PI);
/** Closer than this two places are one, and there is no direction. */
const NEAREST = 2 ** -23;

const curve = (points: number[] = []): X3DCurve => ({ points: new Float32Array(points), count: points.length / 2 });
const newBody = (): X3DBody => ({ vectors: new Float32Array(12), cone: new Float32Array(8), hasCone: false });
export const newListener = newBody;
export const newEmitter = (): X3DEmitter => ({
    ...newBody(), innerRadius: 0, innerRadiusAngle: 0, channelCount: 1, channelRadius: 0, channelAzimuths: new Float32Array(1),
    volume: curve(), lfe: curve(), lpfDirect: curve(), lpfReverb: curve(), reverb: curve(), curveDistanceScaler: 1, dopplerScaler: 1,
});
export const newSettings = (): X3DSettings => ({
    matrix: new Float32Array(1), delay: new Float32Array(2), lpfDirect: 0, lpfReverb: 0, reverb: 0, doppler: 0,
    emitterToListenerAngle: 0, distance: 0, emitterVelocity: 0, listenerVelocity: 0,
});

const LPF_DIRECT_DEFAULT = curve([0, 1, 1, 0.75]);
const LPF_REVERB_DEFAULT = curve([0, 0.75, 1, 0.75]);
const REVERB_DEFAULT = curve([0, 1, 1, 0]);

const deg = (degrees: number): number => degrees * Math.PI / 180;
const LFE = NaN;
/** Where the speakers of a channel mask stand, in the order of its channels. */
// @transient(constant table)
const SPEAKERS = new Map<number, readonly number[]>(([
    [0x003, [-90, 90]],
    [0x00b, [-90, 90, LFE]],
    [0x107, [-45, 45, 0, 180]],
    [0x033, [-45, 45, -135, 135]],
    [0x03b, [-45, 45, LFE, -135, 135]],
    [0x03f, [-45, 45, 0, LFE, -135, 135]],
    [0x60f, [-45, 45, 0, LFE, -90, 90]],
    [0x0ff, [-45, 45, 0, LFE, -135, 135, -22.5, 22.5]],
    [0x63f, [-45, 45, 0, LFE, -135, 135, -90, 90]],
] as [number, number[]][]).map(([mask, azimuths]) => [mask, azimuths.map(deg)]));

/** The speakers that share a source, clockwise from the left of the back. */
interface Ring { channels: number[]; azimuths: number[]; lfe: number }
const ringOf = (azimuths: readonly number[], zeroCenter: boolean): Ring => {
    const channels = azimuths.map((_, i) => i)
        .filter(i => !Number.isNaN(azimuths[i]!) && !(zeroCenter && azimuths[i] === 0))
        .sort((a, b) => azimuths[a]! - azimuths[b]!);
    return { channels, azimuths: channels.map(i => azimuths[i]!), lfe: azimuths.findIndex(Number.isNaN) };
};
// @transient(constant table)
const RINGS = new Map([...SPEAKERS].map(([mask, azimuths]) => [mask, [ringOf(azimuths, false), ringOf(azimuths, true)] as const]));

function curveAt(own: X3DCurve, standard: X3DCurve, distance: number): number {
    const { points, count } = own.count ? own : standard;
    for (let i = 1; i < count; i++) {
        const to = points[2 * i]!;
        // Of two points at one distance the second counts.
        if (distance >= to) continue;
        const from = points[2 * i - 2]!, value = points[2 * i - 1]!;
        return value + (points[2 * i + 1]! - value) * (distance - from) / (to - from);
    }
    return points[2 * count - 1]!;
}

/** Without a curve the volume is halved with each doubling of the distance. */
const volumeAt = (own: X3DCurve, distance: number): number =>
    own.count ? curveAt(own, own, distance) : distance > 1 ? 1 / distance : 1;

const dot = (a: Float32Array, at: number, x: number, y: number, z: number): number => a[at]! * x + a[at + 1]! * y + a[at + 2]! * z;

/** 0 inside the inner cone, 1 outside the outer one; between them it follows the cosine of the direction. */
function outsideCone(body: X3DBody, apart: boolean, cosine: number): number {
    // A cone of no width is never entered and a full one never left, whatever the rounding says.
    if (body.cone[1] === 0) return 1;
    if (!apart || body.cone[0]! >= FULL_TURN) return 0;
    const inner = Math.cos(body.cone[0]! / 2), outer = Math.cos(body.cone[1]! / 2);
    return cosine >= inner ? 0 : cosine <= outer ? 1 : (inner - cosine) / (inner - outer);
}
const CONE_VOLUME = 2, CONE_LPF = 4, CONE_REVERB = 6;
const coneValue = (body: X3DBody, field: number, outside: number): number =>
    body.cone[field]! + (body.cone[field + 1]! - body.cone[field]!) * outside;

/** Give `gain` to the two speakers beside this direction. */
function pan(ring: Ring, azimuth: number, gain: number, matrix: Float32Array, source: number, sources: number): void {
    const { channels, azimuths } = ring, count = channels.length;
    let right = 0;
    while (right < count && azimuths[right]! < azimuth) right++;
    const left = (right + count - 1) % count;
    right %= count;
    const turn = 2 * Math.PI;
    const gap = (azimuths[right]! - azimuths[left]! + turn) % turn || turn;
    const share = ((azimuth - azimuths[left]! + turn) % turn) / gap * (Math.PI / 2);
    const toLeft = Math.cos(share), toRight = Math.sin(share), sum = toLeft + toRight;
    matrix[channels[left]! * sources + source]! += gain * toLeft / sum;
    matrix[channels[right]! * sources + source]! += gain * toRight / sum;
}

function hasLfeChannel(emitter: X3DEmitter): boolean {
    if (emitter.channelCount > 1) for (let i = 0; i < emitter.channelCount; i++) if (emitter.channelAzimuths[i]! >= FULL_TURN) return true;
    return false;
}

const clamp = (value: number, low: number, high: number): number => value < low ? low : value > high ? high : value;

/** The parts of `out` that `flags` asks for, and the distance. */
export function calculate3DAudio(
    channelMask: number, speedOfSound: number, listener: X3DBody, emitter: X3DEmitter, flags: number, speakers: number, out: X3DSettings,
): void {
    const L = listener.vectors, E = emitter.vectors;
    const x = E[POSITION]! - L[POSITION]!, y = E[POSITION + 1]! - L[POSITION + 1]!, z = E[POSITION + 2]! - L[POSITION + 2]!;
    const distance = out.distance = Math.hypot(x, y, z);
    // A float, as the distances of the curves are: a source at exactly one of them is there.
    const near = Math.fround(distance / emitter.curveDistanceScaler);
    // From the emitter to the listener; no direction when both are at one place.
    const apart = distance > NEAREST, inverse = apart ? 1 / distance : 0;
    const toX = -x * inverse, toY = -y * inverse, toZ = -z * inverse;

    const emitterCosine = apart ? dot(E, FRONT, toX, toY, toZ) : 0;
    const emitterCone = emitter.hasCone && emitter.channelCount === 1;
    const outsideEmitter = emitterCone ? outsideCone(emitter, apart, emitterCosine) : 0;
    const outsideListener = listener.hasCone ? outsideCone(listener, apart, -dot(L, FRONT, toX, toY, toZ)) : 0;
    const cones = (field: number): number =>
        (emitterCone ? coneValue(emitter, field, outsideEmitter) : 1) * (listener.hasCone ? coneValue(listener, field, outsideListener) : 1);
    /** The emitter's cone is a factor of the filter, the listener's one is taken off it. */
    const filter = (level: number): number => clamp(
        level * (emitterCone ? coneValue(emitter, CONE_LPF, outsideEmitter) : 1)
            - (listener.hasCone ? coneValue(listener, CONE_LPF, outsideListener) : 0), 0, 1);

    if (flags & X3DAUDIO_CALCULATE_LPF_DIRECT) out.lpfDirect = filter(curveAt(emitter.lpfDirect, LPF_DIRECT_DEFAULT, near));
    if (flags & X3DAUDIO_CALCULATE_LPF_REVERB) out.lpfReverb = filter(curveAt(emitter.lpfReverb, LPF_REVERB_DEFAULT, near));
    if (flags & X3DAUDIO_CALCULATE_REVERB) out.reverb = curveAt(emitter.reverb, REVERB_DEFAULT, near) * cones(CONE_REVERB);
    if (flags & X3DAUDIO_CALCULATE_EMITTER_ANGLE) out.emitterToListenerAngle = Math.acos(clamp(emitterCosine, -1, 1));

    if (flags & X3DAUDIO_CALCULATE_DOPPLER) {
        out.emitterVelocity = dot(E, VELOCITY, toX, toY, toZ);
        out.listenerVelocity = dot(L, VELOCITY, toX, toY, toZ);
        const limit = belowFloat(speedOfSound), scaler = emitter.dopplerScaler;
        out.doppler = (speedOfSound - clamp(out.listenerVelocity * scaler, -limit, limit))
            / (speedOfSound - clamp(out.emitterVelocity * scaler, -limit, limit));
    }

    if (!(flags & (X3DAUDIO_CALCULATE_MATRIX | X3DAUDIO_CALCULATE_DELAY))) return;
    // The axes of the listener; right = top x front.
    const rightX = L[TOP + 1]! * L[FRONT + 2]! - L[TOP + 2]! * L[FRONT + 1]!;
    const rightY = L[TOP + 2]! * L[FRONT]! - L[TOP]! * L[FRONT + 2]!;
    const rightZ = L[TOP]! * L[FRONT + 1]! - L[TOP + 1]! * L[FRONT]!;

    if (flags & X3DAUDIO_CALCULATE_DELAY) {
        // The far ear hears the source up to a millisecond later.
        const side = x * rightX + y * rightY + z * rightZ, ahead = dot(L, FRONT, x, y, z);
        const across = Math.hypot(side, ahead), later = across > NEAREST ? side / across : 0;
        out.delay[0] = Math.max(0, later);
        out.delay[1] = Math.max(0, -later);
    }
    if (!(flags & X3DAUDIO_CALCULATE_MATRIX)) return;

    const sources = emitter.channelCount, matrix = out.matrix;
    const volume = volumeAt(emitter.volume, near) * cones(CONE_VOLUME);
    const lfeVolume = volumeAt(emitter.lfe, near) * cones(CONE_VOLUME);
    const rings = RINGS.get(channelMask);
    const ring = rings?.[flags & X3DAUDIO_CALCULATE_ZEROCENTER ? 1 : 0];
    const redirect = flags & X3DAUDIO_CALCULATE_REDIRECT_TO_LFE && ring && ring.lfe >= 0 && !hasLfeChannel(emitter);
    // The cones do not reach what several channels send to the subwoofer.
    const redirected = sources > 1 ? volumeAt(emitter.lfe, near) / sources : lfeVolume;
    matrix.fill(0, 0, sources * speakers);
    // The axes of the emitter, for the places of its channels.
    const eRightX = E[TOP + 1]! * E[FRONT + 2]! - E[TOP + 2]! * E[FRONT + 1]!;
    const eRightY = E[TOP + 2]! * E[FRONT]! - E[TOP]! * E[FRONT + 2]!;
    const eRightZ = E[TOP]! * E[FRONT + 1]! - E[TOP + 1]! * E[FRONT]!;

    for (let source = 0; source < sources; source++) {
        const azimuth = sources > 1 ? emitter.channelAzimuths[source]! : 0;
        if (azimuth >= FULL_TURN) {
            if (ring && ring.lfe >= 0) matrix[ring.lfe * sources + source] = lfeVolume;
            continue;
        }
        if (!ring) { matrix[source] = volume; continue; }
        let cx = x, cy = y, cz = z;
        if (sources > 1) {
            const sin = Math.sin(azimuth) * emitter.channelRadius, cos = Math.cos(azimuth) * emitter.channelRadius;
            cx += eRightX * sin + E[FRONT]! * cos;
            cy += eRightY * sin + E[FRONT + 1]! * cos;
            cz += eRightZ * sin + E[FRONT + 2]! * cos;
        }
        const side = cx * rightX + cy * rightY + cz * rightZ, ahead = dot(L, FRONT, cx, cy, cz), up = dot(L, TOP, cx, cy, cz);
        const across = Math.hypot(side, ahead), count = ring.channels.length;
        // Inside the inner radius the source moves over to the opposite side, and in its inner half to all speakers.
        const everywhere = across > NEAREST ? emitter.innerRadius > 0 ? Math.max(0, 1 - 2 * across / emitter.innerRadius) : 0 : 1;
        if (everywhere > 0) for (const channel of ring.channels) matrix[channel * sources + source] = volume * everywhere / count;
        if (everywhere < 1) {
            const reach = emitter.innerRadius + up * Math.sin(emitter.innerRadiusAngle);
            const direction = Math.atan2(side, ahead), rest = volume * (1 - everywhere);
            if (across >= reach) pan(ring, direction, rest, matrix, source, sources);
            else {
                const share = (1 + across / reach) * (Math.PI / 4), here = Math.sin(share), opposite = Math.cos(share), sum = here + opposite;
                pan(ring, direction, rest * here / sum, matrix, source, sources);
                pan(ring, direction > 0 ? direction - Math.PI : direction + Math.PI, rest * opposite / sum, matrix, source, sources);
            }
        }
        if (redirect) matrix[ring.lfe * sources + source] = redirected;
    }
}

// @transient(scratch of one call)
const floatScratch = new Float32Array(1), wordScratch = new Uint32Array(floatScratch.buffer);
/** The next smaller float of a positive one. */
export function belowFloat(value: number): number {
    floatScratch[0] = value;
    wordScratch[0] = wordScratch[0]! - 1;
    return floatScratch[0]!;
}
