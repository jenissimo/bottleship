#!/usr/bin/env bun
/**
 * Checks draws from the GL call to the pixel: each scene runs on the browser's WebGL2 and, through
 * the exports of opengl32 and its renderer, on WebGPU, and the pixels must agree.
 *
 *   bun tools/opengl-scenes/run.ts [--headed]
 */

import { join } from "node:path";
import { reportComparison } from "../run-browser-page";

await reportComparison(join(import.meta.dir, "page.ts"), "scenes");
