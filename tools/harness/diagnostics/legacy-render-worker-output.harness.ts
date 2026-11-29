import { closeHarnessConnection, harness } from "../../harness";

const fingerprint = `
    const screen = await System.getInstance().services.render.captureScreen();
    if (!screen?.size) throw new Error("no screen capture");
    const bitmap = await createImageBitmap(screen);
    const pixel = new OffscreenCanvas(1, 1).getContext("2d");
    pixel.drawImage(bitmap, bitmap.width >> 1, bitmap.height >> 1, 1, 1, 0, 0, 1, 1);
    bitmap.close();
    const center = Array.from(pixel.getImageData(0, 0, 1, 1).data);
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await screen.arrayBuffer())));
    return { center, hash: hash.map(b => b.toString(16).padStart(2, "0")).join(""), stats: executor.getTransportStats?.() ?? null };
`;
const glColor = `
    const mod = System.getInstance().process.getModule("opengl32");
    const invoke = (name, args) => mod.exports[name]({}, System.getInstance().process.getCurrentMemory(), args);
    invoke("glDisable", [0x0c11]);
    invoke("glColorMask", [1, 1, 1, 1]);
    invoke("glClearColor", [0x3f800000, 0, 0x3f800000, 0x3f800000]);
    invoke("glClear", [0x4000]);
    const ctx = mod.getContext();
    ctx.presenter.flushForReadback();
    await ctx.presenter.present();
    await ctx.presenter.presentsSettled();
    const executor = ctx.executor;
    ${fingerprint}
`;
const glideColor = `
    const mod = System.getInstance().process.getModule("glide2x");
    mod.exports["_grBufferClear@12"]({}, System.getInstance().process.getCurrentMemory(), [0xffff00ff, 0xff, 0xffff]);
    await mod.context.presenter.readBackBuffer();
    const presented = await mod.context.presenter.presentFrame(0);
    if (!presented) throw new Error("Glide clear was not presented");
    await mod.context.presenter.presentsSettled();
    const executor = mod.context.executor;
    ${fingerprint}
`;
const glBundle = process.env.OPENGL_WGB, glideBundle = process.env.GLIDE_WGB;
if (!glBundle || !glideBundle) throw new Error("Set OPENGL_WGB to Quake II and GLIDE_WGB to Carmageddon II");

const arms = [
    { name: "opengl", flag: "__openglRenderWorker", bundle: glBundle, script: glColor },
    { name: "glide", flag: "__glideRenderWorker", bundle: glideBundle, script: glideColor },
];
try {
    for (const arm of arms) {
        let reference: string | undefined;
        for (const override of [false, false, null]) {
            const remote = override !== false;
            const run = await harness().reload().call("setWorkerFlag", arm.flag, override)
                .openWgb(arm.bundle, { reload: false }).tickFrames(180, { park: true })
                .call("evalWorker", arm.script).pause().run();
            const sample = run.named.evalWorker as { hash: string; center: number[]; stats?: { frames: number } } | undefined;
            console.log(JSON.stringify({ name: arm.name, remote, sample, error: run.error }));
            if (!run.ok || !sample?.hash || sample.center.join() !== "255,0,255,255" ||
                (remote && !sample.stats?.frames)) throw new Error("Expected an opaque magenta frame");
            const { hash } = sample;
            if (reference && hash !== reference) throw new Error(`${arm.name} output pixels differ`);
            reference = hash;
        }
    }
} finally {
    await harness().call("setWorkerFlag", "__openglRenderWorker", null).call("setWorkerFlag", "__glideRenderWorker", null).run();
    closeHarnessConnection();
}
