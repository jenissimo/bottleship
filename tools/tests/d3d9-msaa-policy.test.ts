import { describe, expect, test } from "bun:test";
import {
    D3DMULTISAMPLE_2_SAMPLES,
    D3DMULTISAMPLE_4_SAMPLES,
    D3DMULTISAMPLE_NONE,
    D3DMULTISAMPLE_NONMASKABLE,
    normalizePortableWebGpuSampleCount,
    resolveDxMsaaPolicy,
} from "../../src/worker/backends/webgpu/shared/msaa-policy";
import { d3d9MsaaSampleCount, getD3D9MsaaCapabilityContract, setD3D9MsaaCapabilityContract } from "../../src/worker/backends/webgpu/d3d9/multisample";
import { checkDxDeviceMultiSampleType, isDxMultiSampleTypeSupported } from "../../src/worker/backends/webgpu/shared/dx-format-support";

describe("D3D multisample policy", () => {
    test("D3D9 NONE exposes one quality and one-sample attachments", () => {
        const policy = resolveDxMsaaPolicy(9, D3DMULTISAMPLE_NONE);
        expect(policy).toEqual({
            version: 9,
            requestedType: 0,
            requestedSampleCount: 1,
            sampleCount: 1,
            qualityLevels: 1,
            supported: true,
            needsResolve: false,
            reason: null,
        });
        expect(isDxMultiSampleTypeSupported(9, D3DMULTISAMPLE_NONE)).toBe(true);
    });

    test("D3D9 nonmaskable is one sample, not a refusal", () => {
        // DXVK reaches this arithmetically: sampleCount = max(MultiSampleType, 1), and a
        // one-sample attachment is always available, so the query succeeds.
        const policy = resolveDxMsaaPolicy(9, D3DMULTISAMPLE_NONMASKABLE);
        expect(policy.supported).toBe(true);
        expect(policy.sampleCount).toBe(1);
        expect(policy.qualityLevels).toBe(1);
        expect(policy.needsResolve).toBe(false);
        expect(policy.reason).toBeNull();
        expect(isDxMultiSampleTypeSupported(9, D3DMULTISAMPLE_NONMASKABLE)).toBe(true);
    });

    test("D3D9 fixed-count requests refuse without a fake GPU plan", () => {
        for (const sampleType of [D3DMULTISAMPLE_2_SAMPLES, D3DMULTISAMPLE_4_SAMPLES]) {
            const policy = resolveDxMsaaPolicy(9, sampleType);
            expect(policy.supported).toBe(false);
            expect(policy.qualityLevels).toBe(0);
            expect(policy.sampleCount).toBe(1);
            expect(policy.needsResolve).toBe(false);
            expect(policy.reason).toContain("single-sample");
            expect(isDxMultiSampleTypeSupported(9, sampleType)).toBe(false);
        }
    });

    test("D3D8 draws two and four samples with the portable four", () => {
        for (const type of [D3DMULTISAMPLE_2_SAMPLES, D3DMULTISAMPLE_4_SAMPLES]) {
            expect(resolveDxMsaaPolicy(8, type)).toMatchObject({
                requestedSampleCount: type, sampleCount: 4, supported: true, qualityLevels: 1, needsResolve: true,
            });
        }
    });

    test("D3D9 offers two samples where the GPU has four, and draws them with four", () => {
        const before = getD3D9MsaaCapabilityContract();
        const check = (type: number) => checkDxDeviceMultiSampleType(9, 0, 1, 22, 1, type);
        try {
            setD3D9MsaaCapabilityContract({ supportsSampleCount: (count) => count === 4 });
            expect([2, 3, 4, 8].map(check)).toEqual([0, 0x8876086a, 0, 0x8876086a]);
            expect([2, 3, 4, 8].map(d3d9MsaaSampleCount)).toEqual([4, null, 4, null]);
            setD3D9MsaaCapabilityContract({ supportsSampleCount: () => false });
            expect([2, 4].map(check)).toEqual([0x8876086a, 0x8876086a]);
        } finally {
            setD3D9MsaaCapabilityContract(before);
        }
    });

    test("unknown types are rejected and cannot leak a sample count", () => {
        const policy = resolveDxMsaaPolicy(9, 16);
        expect(policy.supported).toBe(false);
        expect(policy.requestedSampleCount).toBe(0);
        expect(policy.sampleCount).toBe(1);
        expect(policy.reason).toEqual(expect.any(String));
    });

    test("the shared D3D8 executor seam never forwards a two-sample preference", () => {
        expect(normalizePortableWebGpuSampleCount(2)).toBe(1);
        expect(normalizePortableWebGpuSampleCount(4)).toBe(4);
        expect(normalizePortableWebGpuSampleCount(0)).toBe(1);
    });
});
