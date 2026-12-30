export const MAX_WGB_MANIFEST_BYTES = 1024 * 1024;
export const MAX_WGB_REGISTRY_BYTES = 16 * 1024 * 1024;
export const MAX_WGB_ENTRYPOINT_BYTES = 256 * 1024 * 1024;
/** The title's shaders, for the pipeline library of a player who has not met them yet. */
export const WGB_SHADERS_ENTRY = "wgb-shaders.bin";
export const MAX_WGB_SHADERS_BYTES = 64 * 1024 * 1024;
/** What the title's programs spend their time in, for a player whose machine does not find it out itself, or not yet. */
export const WGB_HOT_CODE_ENTRY = "wgb-hot-code.bin";
export const MAX_WGB_HOT_CODE_BYTES = 8 * 1024 * 1024;
export const WGB_ZIP_OPTIONS = { maxIndexBytes: 64 * 1024 * 1024 } as const;
