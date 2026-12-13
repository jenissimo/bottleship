import {expect, test} from 'bun:test';
import {exports as processApi} from '../../src/worker/modules/kernel32/process/process';

const mem = new Uint8Array(0);
const ctx = {} as never;
test('PF0 reports the Pentium FDIV erratum, not ordinary x87 availability', () => {
    expect(processApi.IsProcessorFeaturePresent!(ctx, mem, [0])).toEqual({value: 0, stackCleanup: 4});
    // No erratum and no software FPU emulation are compatible, independent facts.
    expect(processApi.IsProcessorFeaturePresent!(ctx, mem, [1])).toEqual({value: 0, stackCleanup: 4});
});
test('the erratum correction leaves existing instruction feature answers and ABI intact', () => {
    for (const feature of [2, 3, 6, 8, 10, 13]) {
        expect(processApi.IsProcessorFeaturePresent!(ctx, mem, [feature])).toEqual({value: 1, stackCleanup: 4});
    }
    expect(processApi.IsProcessorFeaturePresent!(ctx, mem, [999])).toEqual({value: 0, stackCleanup: 4});
});
