import { describe, expect, test } from "bun:test";
import { DEFAULT_UI_SETTINGS, fullscreenAspectSize, storedFullscreenAspect } from "../../src/ui-settings";

describe("fullscreen aspect", () => {
  test("follows the resolution of the game by default", () => {
    expect(DEFAULT_UI_SETTINGS.fullscreenAspect).toBe("game");
    expect(fullscreenAspectSize("game", { width: 1920, height: 1080 })).toEqual({ w: 1920, h: 1080 });
    expect(fullscreenAspectSize("game", { width: 640, height: 480 })).toEqual({ w: 640, h: 480 });
    expect(fullscreenAspectSize("16:10", { width: 640, height: 480 })).toEqual({ w: 16, h: 10 });
  });

  test("the 4:3 that older versions stored on their own is not taken for a choice", () => {
    expect(storedFullscreenAspect({ fullscreenAspectPreset: "4:3" })).toBe("game");
    expect(storedFullscreenAspect({ fullscreenAspectPreset: "16:9" })).toBe("16:9");
    expect(storedFullscreenAspect({ fullscreenAspect: "4:3", fullscreenAspectPreset: "16:9" })).toBe("4:3");
    expect(storedFullscreenAspect({ fullscreenAspect: "wide" })).toBe("game");
    expect(storedFullscreenAspect({})).toBe("game");
  });
});