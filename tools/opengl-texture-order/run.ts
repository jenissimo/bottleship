/**
 * Changes one texture between the draws of a frame and checks that every draw shows the texture as
 * it was then, with the renderer in the same thread and behind packets.
 *
 *   bun tools/opengl-texture-order/run.ts
 */
import { join } from "node:path";
import { runBrowserPage } from "../run-browser-page";

const answer = await runBrowserPage<{ problems: string[]; checked: number }>(join(import.meta.dir, "page.ts"));
const problems = "error" in answer ? [answer.error] : answer.problems;
for (const problem of problems) console.error(problem);
if (!("error" in answer)) console.log(`${answer.checked - problems.length} of ${answer.checked} pictures are right`);
process.exit(problems.length ? 1 : 0);