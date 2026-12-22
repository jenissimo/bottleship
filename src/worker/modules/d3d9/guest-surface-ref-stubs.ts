/**
 * IDirect3DSurface9::AddRef and Release, answered in guest code.
 *
 * A mip level or cube face has no count of its own: every reference taken through it lands on
 * the parent texture (state.ts addD3D9ComRef). The dword at D3D9_SURFACE_REF_OWNER_OFFSET names
 * the object that is counted — the parent, or the surface itself — so the guest body follows the
 * same rule; resource-registry's SurfaceRegistry is its only writer, and 0 traps.
 *
 * Everything else is the Texture9 pair's contract (guest-addref-stub.ts, guest-release-stub.ts):
 * the vtable gate, the 1->0 transition left to JS, the guest word pinned as the count of record,
 * and refusal under `__d3d9NoGuestComStubs` / `__d3d9MirrorRefcount`. An oracle run of that pair
 * keeps these off as well, so every count it compares still moves through JS.
 */

import { D3D9_COM_REFCOUNT_OFFSET, D3D9_SURFACE_REF_OWNER_OFFSET, pinGuestRefcountStore } from './com-refs';

const ADD_REF = 'IDirect3DSurface9_AddRef';
const RELEASE = 'IDirect3DSurface9_Release';

interface SurfaceStubFlags {
    __d3d9NoGuestComStubs?: boolean;
    __d3d9MirrorRefcount?: boolean;
    __d3d9AddRefStubVerify?: boolean;
    __d3d9ReleaseStubVerify?: boolean;
}
const flags = globalThis as SurfaceStubFlags;

interface RefStubDispatcher {
    registerGuestIncRefStub?(dll: string, fn: string, spec: {
        fieldOffset: number; popBytes: number; kind: 'inc' | 'dec'; ownerField: number;
    }): void;
    setIncRefExpectedVtable?(dll: string, fn: string, addr: number): void;
    incRefStubStatus?(dll: string, fn: string): { installed: boolean; verify: boolean; vtable: number };
}

// @transient(rebound by the stub registration at init)
let boundDispatcher: RefStubDispatcher | null = null;
// @participant(d3d9)
let pendingVtable = 0;

/** Install both bodies. Called once, at D3D9 fast-path registration. */
export function registerGuestSurfaceRefStubs(dispatcher: unknown): void {
    if (flags.__d3d9NoGuestComStubs || flags.__d3d9MirrorRefcount
        || flags.__d3d9AddRefStubVerify || flags.__d3d9ReleaseStubVerify) return;
    const d = dispatcher as RefStubDispatcher;
    if (typeof d?.registerGuestIncRefStub !== 'function') return;
    boundDispatcher = d;
    const spec = {
        fieldOffset: D3D9_COM_REFCOUNT_OFFSET,
        ownerField: D3D9_SURFACE_REF_OWNER_OFFSET,
        popBytes: 4,          // stdcall (this)
    };
    d.registerGuestIncRefStub('d3d9', ADD_REF, { ...spec, kind: 'inc' });
    d.registerGuestIncRefStub('d3d9', RELEASE, { ...spec, kind: 'dec' });
    pinGuestRefcountStore();
    if (pendingVtable) publishSurface9Vtable(pendingVtable);
}

/** The live IDirect3DSurface9 vtable, or 0 when the vtables are torn down (everything traps). */
export function publishSurface9Vtable(vtableAddr: number): void {
    pendingVtable = vtableAddr >>> 0;
    boundDispatcher?.setIncRefExpectedVtable?.('d3d9', ADD_REF, pendingVtable);
    boundDispatcher?.setIncRefExpectedVtable?.('d3d9', RELEASE, pendingVtable);
}

export function d3d9GuestSurfaceRefStats(): { addRef: boolean; release: boolean; vtablePublished: string } {
    const of = (fn: string) => boundDispatcher?.incRefStubStatus?.('d3d9', fn);
    return {
        addRef: !!of(ADD_REF)?.installed,
        release: !!of(RELEASE)?.installed,
        vtablePublished: `0x${(of(RELEASE)?.vtable ?? pendingVtable).toString(16)}`,
    };
}

/** Test hook: drop all installation state (no runtime path unregisters a patched stub). */
export function resetGuestSurfaceRefStubsForTests(): void {
    boundDispatcher = null;
    pendingVtable = 0;
}