#!/usr/bin/env bun
/**
 * Prints what a draw with a program costs, without comparing it with anything.
 *
 *   bun tools/opengl-scenes/draw-cost.ts [--headed]
 */

import { join } from "node:path";
import { runBrowserPage } from "../run-browser-page";

const answer = await runBrowserPage<{ lines: string[] }>(join(import.meta.dir, "draw-cost-page.ts"), { headed: process.argv.includes("--headed") });
console.log("error" in answer ? answer.error : answer.lines.join("\n"));
process.exit("error" in answer ? 1 : 0);
