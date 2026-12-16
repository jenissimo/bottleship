interface DesktopMode { width: number; height: number; bpp: number; refreshRate: number }

/** Offer the host's aspect through the emulated adapter, before mode enumeration.
 * A later Win32, DDraw, D3D, Glide or WGL mode set still belongs to the guest. */
export function offerDesktopMode(config: { screenResolution: DesktopMode; supportedResolutions: DesktopMode[] },
    request?: { width: number; height: number }) {
    if (!request) return;
    const { width, height } = request;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 640 || width > 1920
        || height < 480 || height > 1080 || width < height || width % 2 || height % 2) return;
    const { bpp, refreshRate } = config.screenResolution;
    // Preserve the advertised formats, order, and all old mode indices.
    const modes = [...config.supportedResolutions];
    for (const depth of new Set([bpp, ...modes.map(m => m.bpp)])) {
        if ((depth === 16 || depth === 32 || depth === bpp)
            && !modes.some(m => m.width === width && m.height === height && m.bpp === depth))
            modes.push({ width, height, bpp: depth, refreshRate });
    }
    config.supportedResolutions = modes;
    config.screenResolution = { ...config.screenResolution, width, height };
}
