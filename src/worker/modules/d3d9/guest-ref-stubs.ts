/**
 * AddRef and Release of the D3D9 objects other than the device and textures, answered in guest code.
 *
 * Unreal Engine 3 takes and drops a vertex declaration around its draws, some 80 times a frame,
 * and a trap costs many times what the count does.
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

const INTERFACES = [
    'IDirect3DSurface9', 'IDirect3DCubeTexture9', 'IDirect3DVertexBuffer9', 'IDirect3DIndexBuffer9',
    'IDirect3DVertexDeclaration9', 'IDirect3DVertexShader9', 'IDirect3DPixelShader9', 'IDirect3DStateBlock9',
];

interface RefStubFlags {
    __d3d9NoGuestComStubs?: boolean;
    __d3d9MirrorRefcount?: boolean;
    __d3d9AddRefStubVerify?: boolean;
    __d3d9ReleaseStubVerify?: boolean;
}
const flags = globalThis as RefStubFlags;

interface RefStubDispatcher {
    registerGuestIncRefStub?(dll: string, fn: string, spec: {
        fieldOffset: number; popBytes: number; kind: 'inc' | 'dec'; ownerField?: number;
    }): void;
    setIncRefExpectedVtable?(dll: string, fn: string, addr: number): void;
    incRefStubStatus?(dll: string, fn: string): { installed: boolean; verify: boolean; vtable: number };
}

// @transient(rebound by the stub registration at init)
let boundDispatcher: RefStubDispatcher | null = null;
// @participant(d3d9)
let vtableOf: (iface: string) => number = () => 0;

/** Install the bodies. Called once, at D3D9 fast-path registration. */
export function registerGuestRefStubs(dispatcher: unknown): void {
    if (flags.__d3d9NoGuestComStubs || flags.__d3d9MirrorRefcount
        || flags.__d3d9AddRefStubVerify || flags.__d3d9ReleaseStubVerify) return;
    const d = dispatcher as RefStubDispatcher;
    if (typeof d?.registerGuestIncRefStub !== 'function') return;
    boundDispatcher = d;
    for (const iface of INTERFACES) {
        const spec = {
            fieldOffset: D3D9_COM_REFCOUNT_OFFSET,
            ownerField: iface === 'IDirect3DSurface9' ? D3D9_SURFACE_REF_OWNER_OFFSET : undefined,
            popBytes: 4,          // stdcall (this)
        };
        d.registerGuestIncRefStub('d3d9', `${iface}_AddRef`, { ...spec, kind: 'inc' });
        d.registerGuestIncRefStub('d3d9', `${iface}_Release`, { ...spec, kind: 'dec' });
    }
    pinGuestRefcountStore();
    publishGuestRefVtables(vtableOf);
}

/** The live vtable of each interface, or 0 when the vtables are torn down (everything traps). */
export function publishGuestRefVtables(of: (iface: string) => number): void {
    vtableOf = of;
    for (const iface of INTERFACES) {
        const vtable = of(iface) >>> 0;
        boundDispatcher?.setIncRefExpectedVtable?.('d3d9', `${iface}_AddRef`, vtable);
        boundDispatcher?.setIncRefExpectedVtable?.('d3d9', `${iface}_Release`, vtable);
    }
}

export function d3d9GuestRefStubStats(): Record<string, { addRef: boolean; release: boolean; vtablePublished: string }> {
    return Object.fromEntries(INTERFACES.map(iface => {
        const of = (method: string) => boundDispatcher?.incRefStubStatus?.('d3d9', `${iface}_${method}`);
        return [iface, {
            addRef: !!of('AddRef')?.installed,
            release: !!of('Release')?.installed,
            vtablePublished: `0x${(of('Release')?.vtable ?? vtableOf(iface)).toString(16)}`,
        }];
    }));
}

/** Test hook: drop all installation state (no runtime path unregisters a patched stub). */
export function resetGuestRefStubsForTests(): void {
    boundDispatcher = null;
    vtableOf = () => 0;
}
