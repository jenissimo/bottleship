import { expect, test } from 'bun:test';
import { GpuReplyTimeout, withGpuTimeout } from '../../src/gpu-timeout';

test('a GPU request that never answers is rejected after the time limit', async () => {
    const hung = withGpuTimeout('requestAdapter()', new Promise(() => {}), 20);
    await expect(hung).rejects.toBeInstanceOf(GpuReplyTimeout);
    await expect(hung).rejects.toThrow('requestAdapter() did not answer within 20 ms');
});

test('a prompt answer and a prompt failure pass through unchanged', async () => {
    expect(await withGpuTimeout('requestDevice()', Promise.resolve(7), 20)).toBe(7);
    await expect(withGpuTimeout('requestDevice()', Promise.reject(new Error('lost')), 20)).rejects.toThrow('lost');
});
