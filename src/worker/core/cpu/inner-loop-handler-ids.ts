/**
 * Inner-loop HLE handler-id band (128..=255) — engine compute kernels, kept
 * distinct from the WinAPI/CRT tiers (1..=127) so the dispatch byte names the
 * category. Keep in lockstep with the Rust match in `cpu/hypercall.rs`.
 *
 * A module without imports: the library descriptors read these while hypercall-data.ts is
 * still being evaluated.
 */
export const HANDLER_EAGL_SHADER_CONVERT = 128;
// EAGL shader-parameter APPLY converter family (libs/eagl/apply-kernels.ts):
export const HANDLER_EAGL_APPLY_REG_INT = 129;   // FUN_005c85c1 int→float, register layout
export const HANDLER_EAGL_APPLY_REG_FLOAT = 130; // FUN_005c8303 float/copy+ftol, register layout
export const HANDLER_EAGL_APPLY_PACKED = 131;    // FUN_005cad01 float/copy+ftol, packed layout
// EAGL→D3D9 state-token dispatcher, hot classes 1/2/8 (libs/eagl/token-dispatch.ts).
// Config block pointer at OFF_HC_EAGL_TOKEN_CFG_PTR.
export const HANDLER_EAGL_TOKEN_DISPATCH = 132;
// Batch boundaries (same cfg block, version 3):
export const HANDLER_EAGL_COMMIT_CLUSTER = 133; // FUN_005d02d7 → FUN_005cf304 dirty-list walk
export const HANDLER_EAGL_PASS_DRIVER = 134;    // FUN_005d01ec pass-commit element loop
// inflate_fast of a linked-in zlib 1.2 (libs/zlib-inflate).
export const HANDLER_INFLATE_FAST = 135;
// _BuildHierarchy of a linked-in OPCODE (libs/opcode).
export const HANDLER_OPCODE_TREE = 136;
