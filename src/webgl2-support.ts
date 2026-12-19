export function canPresentWithWebGL2(): boolean {
    if (typeof OffscreenCanvas === "undefined") return false;
    try {
        const gl = new OffscreenCanvas(1, 1).getContext("webgl2", { antialias: false });
        if (!gl || gl.isContextLost()) return false;
        gl.getExtension("WEBGL_lose_context")?.loseContext();
        return true;
    } catch {
        return false;
    }
}
