# DXBC shader translator

The worker loads `public/wwt-dxbc.wasm` into a private Wasm instance. Rebuild it
from the repository root with the Rust toolchain pinned in `tools/rust-toolchain.toml`.

```sh
git submodule update --init vendor/webwindows
bun tools/build-wwt-dxbc/build.mjs
bun test tools/tests/d3d1x-dxbc.test.ts tools/tests/d3d1x-translator.test.ts
```

The Cargo build uses the checked-out `d3dgpu-dxbc` crate by path, with network access
disabled. The tests read [checked-in shader inputs](../tests/fixtures/d3d1x/)
on every platform. They require only the shipped Wasm and these fixtures.

The `basic`, `outputs`, `textures` and `compute` inputs are unmodified DXBC from
[WebWindows](https://github.com/jenissimo/WebWindows/tree/ecf57280d27a2bf3718fd569f6bda18f986d24f1/crates/d3dgpu-dxbc/tests)
under its [Apache-2.0](../../LICENSE) option. The remaining pairs come from
BottleShip's [triangle.hlsl](../wwt64-fixtures/triangle.hlsl) compiled by FXC
for shader models 4.0, 4.1 and 5.0. To refresh them on Windows, initialize the
submodule and run these commands from the repository root.

```powershell
./tools/wwt64-fixtures/build.ps1
bun tools/tests/fixtures/d3d1x/refresh.ts
bun test tools/tests/d3d1x-translator.test.ts
```

Use `new DxbcTranslator(module).translate(vsBytes, psBytes)` from
`src/worker/backends/d3d1x/translator.ts`. Match the returned inputs to layout
elements by semantic name (ASCII case-insensitive) and index. Shader locations
come from the translated vertex shader. The pixel shader determines the varying
layout and interpolation of both stages.

Direct3D resources occupy group 0 for the vertex shader and group 1 for the
pixel shader. When `usesDriver` is set, bind a 32-byte uniform at group 2,
binding 0 and set the start instance and base vertex at byte offsets 16 and 20.
The bridge rejects typed buffer views and UAVs until it receives bound view
formats. It also rejects cull distances and unsupported system values.

Container and signature bounds are checked in TypeScript before entering Wasm.
The bridge limits translation to 256 Ki DWORDs and 32,768 instructions per stage,
512 declarations, 64 nested blocks and 64 MiB of private Wasm memory. A trap
invalidates the instance. Only the compiled module is reused after a trap.
