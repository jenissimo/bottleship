/**
 * X3DAUDIO1_7.dll: the structures of X3DAudio.h in guest memory. They are packed to one byte,
 * and every field has four. The mathematics is in core/audio/x3daudio.ts.
 */

import type { IModule } from "../core/module";
import type { Process } from "../core/process";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Mem } from "../core/memory/mem-accessor";
import {
    belowFloat, calculate3DAudio, newEmitter, newListener, newSettings, type X3DBody, type X3DCurve,
    X3DAUDIO_CALCULATE_DELAY, X3DAUDIO_CALCULATE_DOPPLER, X3DAUDIO_CALCULATE_EMITTER_ANGLE, X3DAUDIO_CALCULATE_LPF_DIRECT,
    X3DAUDIO_CALCULATE_LPF_REVERB, X3DAUDIO_CALCULATE_MATRIX, X3DAUDIO_CALCULATE_REVERB,
} from "../core/audio/x3daudio";

/** What the DLL keeps in its 20-byte X3DAUDIO_HANDLE. */
export const X3DAUDIO_HANDLE_OFFSETS = { channelMask: 0, channelCount: 4, lfeChannel: 8, speedOfSound: 12, highestSpeed: 16 } as const;
export const X3DAUDIO_LISTENER_OFFSETS = { OrientFront: 0, OrientTop: 12, Position: 24, Velocity: 36, pCone: 48 } as const;
export const X3DAUDIO_EMITTER_OFFSETS = {
    pCone: 0, OrientFront: 4, OrientTop: 16, Position: 28, Velocity: 40, InnerRadius: 52, InnerRadiusAngle: 56, ChannelCount: 60,
    ChannelRadius: 64, pChannelAzimuths: 68, pVolumeCurve: 72, pLFECurve: 76, pLPFDirectCurve: 80, pLPFReverbCurve: 84,
    pReverbCurve: 88, CurveDistanceScaler: 92, DopplerScaler: 96,
} as const;
export const X3DAUDIO_DISTANCE_CURVE_OFFSETS = { pPoints: 0, PointCount: 4 } as const;
export const X3DAUDIO_DSP_SETTINGS_OFFSETS = {
    pMatrixCoefficients: 0, pDelayTimes: 4, SrcChannelCount: 8, DstChannelCount: 12, LPFDirectCoefficient: 16, LPFReverbCoefficient: 20,
    ReverbLevel: 24, DopplerFactor: 28, EmitterToListenerAngle: 32, EmitterToListenerDistance: 36, EmitterVelocityComponent: 40,
    ListenerVelocityComponent: 44,
} as const;

const H = X3DAUDIO_HANDLE_OFFSETS, L = X3DAUDIO_LISTENER_OFFSETS, E = X3DAUDIO_EMITTER_OFFSETS, D = X3DAUDIO_DSP_SETTINGS_OFFSETS;

const SPEAKER_LOW_FREQUENCY = 0x8;
/** XAUDIO2_MAX_AUDIO_CHANNELS: no voice has more. */
const MAX_CHANNELS = 64;

// The arguments and results of one call. A game places every sound in every frame, so they are not made anew.
// @transient(scratch of one call)
const listener = newListener();
// @transient(scratch of one call)
const emitter = newEmitter();
// @transient(scratch of one call)
const settings = newSettings();

function bitCount(mask: number): number {
    let count = 0;
    for (let rest = mask >>> 0; rest; rest &= rest - 1) count++;
    return count;
}

function calculate(instance: number, listenerAt: number, emitterAt: number, flags: number, settingsAt: number): void {
    const sources = Mem.readUint32(settingsAt + D.SrcChannelCount) ?? 0, speakers = Mem.readUint32(settingsAt + D.DstChannelCount) ?? 0;
    const speed = Mem.readFloat32(instance + H.speedOfSound);
    if (speed === null || !sources || !speakers || sources > MAX_CHANNELS || speakers > MAX_CHANNELS) return;
    if (!Mem.readFloat32Into(listenerAt + L.OrientFront, 12, listener.vectors)
        || !Mem.readFloat32Into(emitterAt + E.OrientFront, 12, emitter.vectors)) return;
    readCone(listener, listenerAt + L.pCone);
    readCone(emitter, emitterAt + E.pCone);

    const float = (offset: number): number => Mem.readFloat32(emitterAt + offset) ?? 0;
    emitter.innerRadius = float(E.InnerRadius);
    emitter.innerRadiusAngle = float(E.InnerRadiusAngle);
    emitter.channelRadius = float(E.ChannelRadius);
    emitter.curveDistanceScaler = float(E.CurveDistanceScaler);
    emitter.dopplerScaler = float(E.DopplerScaler);
    emitter.channelCount = sources;
    if (sources > 1) {
        if (emitter.channelAzimuths.length < sources) emitter.channelAzimuths = new Float32Array(MAX_CHANNELS);
        if (!Mem.readFloat32Into(Mem.readUint32(emitterAt + E.pChannelAzimuths) ?? 0, sources, emitter.channelAzimuths)) return;
    }
    readCurve(emitter.volume, emitterAt + E.pVolumeCurve);
    readCurve(emitter.lfe, emitterAt + E.pLFECurve);
    readCurve(emitter.lpfDirect, emitterAt + E.pLPFDirectCurve);
    readCurve(emitter.lpfReverb, emitterAt + E.pLPFReverbCurve);
    readCurve(emitter.reverb, emitterAt + E.pReverbCurve);

    const cells = sources * speakers;
    if (settings.matrix.length < cells) settings.matrix = new Float32Array(cells);
    calculate3DAudio(Mem.readUint32(instance + H.channelMask) ?? 0, speed, listener, emitter, flags, speakers, settings);

    const put = (offset: number, value: number): void => { Mem.writeFloat32(settingsAt + offset, value); };
    put(D.EmitterToListenerDistance, settings.distance);
    if (flags & X3DAUDIO_CALCULATE_MATRIX) {
        Mem.writeBytes(Mem.readUint32(settingsAt + D.pMatrixCoefficients) ?? 0, new Uint8Array(settings.matrix.buffer, 0, cells * 4));
    }
    if (flags & X3DAUDIO_CALCULATE_DELAY) {
        const delays = Mem.readUint32(settingsAt + D.pDelayTimes) ?? 0;
        for (let ear = 0; ear < Math.min(2, speakers); ear++) Mem.writeFloat32(delays + ear * 4, settings.delay[ear]!);
    }
    if (flags & X3DAUDIO_CALCULATE_LPF_DIRECT) put(D.LPFDirectCoefficient, settings.lpfDirect);
    if (flags & X3DAUDIO_CALCULATE_LPF_REVERB) put(D.LPFReverbCoefficient, settings.lpfReverb);
    if (flags & X3DAUDIO_CALCULATE_REVERB) put(D.ReverbLevel, settings.reverb);
    if (flags & X3DAUDIO_CALCULATE_EMITTER_ANGLE) put(D.EmitterToListenerAngle, settings.emitterToListenerAngle);
    if (flags & X3DAUDIO_CALCULATE_DOPPLER) {
        put(D.DopplerFactor, settings.doppler);
        put(D.EmitterVelocityComponent, settings.emitterVelocity);
        put(D.ListenerVelocityComponent, settings.listenerVelocity);
    }
}

function readCone(body: X3DBody, pointerAt: number): void {
    const cone = Mem.readUint32(pointerAt) ?? 0;
    body.hasCone = cone !== 0 && Mem.readFloat32Into(cone, body.cone.length, body.cone);
}

function readCurve(curve: X3DCurve, pointerAt: number): void {
    const at = Mem.readUint32(pointerAt) ?? 0;
    curve.count = 0;
    if (!at) return;
    const count = Mem.readUint32(at + X3DAUDIO_DISTANCE_CURVE_OFFSETS.PointCount) ?? 0;
    const points = Mem.readUint32(at + X3DAUDIO_DISTANCE_CURVE_OFFSETS.pPoints) ?? 0;
    // Without the last point there is no curve, and no reason to make room for it.
    if (!count || Mem.readFloat32(points + count * 8 - 4) === null) return;
    if (curve.points.length < count * 2) curve.points = new Float32Array(count * 2);
    if (Mem.readFloat32Into(points, count * 2, curve.points)) curve.count = count;
}

export class X3DAudio1_7 implements IModule {
    name = "x3daudio1_7";
    exports: Record<string, ThunkImplementation> = {};

    initialize(_process: Process): void {
        // void X3DAudioInitialize(UINT32 SpeakerChannelMask, FLOAT32 SpeedOfSound, X3DAUDIO_HANDLE Instance)
        this.exports["X3DAudioInitialize"] = (_ctx, _mem, args) => {
            const mask = args[0]! >>> 0, speedBits = args[1]! >>> 0, instance = args[2]! >>> 0;
            Mem.writeUint32(instance + H.channelMask, mask);
            Mem.writeUint32(instance + H.channelCount, bitCount(mask));
            Mem.writeUint32(instance + H.lfeChannel, mask & SPEAKER_LOW_FREQUENCY ? bitCount(mask & (SPEAKER_LOW_FREQUENCY - 1)) : 0xffffffff);
            Mem.writeUint32(instance + H.speedOfSound, speedBits);
            Mem.writeFloat32(instance + H.highestSpeed, belowFloat(Mem.readFloat32(instance + H.speedOfSound) ?? 0));
            return 0;
        };

        // void X3DAudioCalculate(const X3DAUDIO_HANDLE, const X3DAUDIO_LISTENER*, const X3DAUDIO_EMITTER*, UINT32 Flags, X3DAUDIO_DSP_SETTINGS*)
        this.exports["X3DAudioCalculate"] = (_ctx, _mem, args) => {
            calculate(args[0]! >>> 0, args[1]! >>> 0, args[2]! >>> 0, args[3]! >>> 0, args[4]! >>> 0);
            return 0;
        };
    }
}
