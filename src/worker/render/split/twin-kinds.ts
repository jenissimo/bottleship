/**
 * Every twin kind the render worker can build, keyed by the `kind` of the profile whose fronts
 * it serves (types.ts SplitProfile.kind). A new API adds its kind here; order is the order
 * requests are offered in when several kinds answer the same one.
 */

import type { RenderTwinKind } from "./render-twin";
import { d3d9RenderTwinKind } from "../../modules/d3d9/split-twin-kind";
import { d3d8RenderTwinKind } from "../../modules/d3d8/split-twin-kind";

export const RENDER_TWIN_KINDS: Readonly<Record<string, RenderTwinKind>> = {
    d3d9: d3d9RenderTwinKind,
    d3d8: d3d8RenderTwinKind,
};
