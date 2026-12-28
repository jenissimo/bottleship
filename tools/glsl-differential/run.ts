#!/usr/bin/env bun
/**
 * Checks what translated GLSL computes, not only that it is valid WGSL: each case runs on the
 * browser's WebGL2 and, through our translator, on its WebGPU, and the pixels must agree.
 *
 *   bun tools/glsl-differential/run.ts [--headed]
 */

import { join } from "node:path";
import { reportComparison } from "../run-browser-page";

await reportComparison(join(import.meta.dir, "page.ts"), "cases");
