import { expect, test } from 'bun:test';
import { polygonOffsetDepthBias } from '../../src/worker/backends/webgpu/opengl/opengl-pipeline-factory';

test('polygon offset units round the same way for both signs', () => {
    for (const [units, bias] of [[0.5, 1], [1.5, 2], [2.5, 3], [0.25, 0], [1, 1], [4.6, 5]]) {
        expect(polygonOffsetDepthBias(units)).toBe(bias);
        expect(polygonOffsetDepthBias(-units)).toBe(bias === 0 ? 0 : -bias);
    }
});

test('polygon offset units stay in the signed 32-bit range', () => {
    expect(polygonOffsetDepthBias(1e12)).toBe(2147483647);
    expect(polygonOffsetDepthBias(-1e12)).toBe(-2147483648);
    for (const units of [NaN, Infinity, -Infinity]) expect(polygonOffsetDepthBias(units)).toBe(0);
});
