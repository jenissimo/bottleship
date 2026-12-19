# WebGL2 shader translator

The graphics worker first tries WebGPU. If it cannot acquire an adapter or create a device, it loads the WebGL2 module and this translator. The caller must pass an unclaimed OffscreenCanvas. The worker reports the selected renderer in the graphics_backend_ready event independently of the CPU backend.

The translator takes a JSON pair of WGSL source and entry point, validates the module with Naga and generates GLSL ES 3.00. The return value also maps uniform blocks and combined samplers to the original bind groups. The worker caches up to 256 translations per device. The client must read the result before the next call to reserve.

Rebuild from this directory with Rust and Cargo.

```sh
rustup target add wasm32-unknown-unknown
cargo build --locked --target wasm32-unknown-unknown --release
cp target/wasm32-unknown-unknown/release/webgl2_shaders.wasm ../../public/webgl2-shaders.wasm
cd ../..
bun test tools/tests/webgl2-fallback.test.ts
```

Dependency license texts ship in public/webgl2-shaders.NOTICES.txt. Refresh these when updating Cargo.lock.

The device implements the rendering subset used by BottleShip. DirectDraw can use its CPU conversion paths. General compute passes, storage buffers in shaders, multisample resolves, arbitrary depth readback and WebGL context recovery are outside this subset. The offscreen target keeps the emulated texture orientation until the final flipped blit. Check presentation, input, audio and restore in a browser with WebGPU enabled, absent and with requestAdapter returning null.
