// While the pointer is not locked, the browser acts on the keys the game gets: in Burnout
// Paradise F1 switches the menu page and also opened Chrome's help in a new tab.

import { describe, expect, test } from "bun:test";
import { gameTakesKeyDefault } from "../../src/app/hardware-key-vk";

const press = (code: string, held: { ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean } = {}) =>
    gameTakesKeyDefault({ code, ctrlKey: false, altKey: false, metaKey: false, ...held });

describe("keys of a running game and the browser", () => {
    test.each(["F1", "F3", "F5", "F7", "F10", "Tab", "Space", "Backspace", "Slash", "Quote", "KeyA"])(
        "%s goes to the game only", (code) => expect(press(code)).toBe(true));

    test("a tapped Alt does not open the browser menu", () => {
        // The key-down carries altKey, the key-up does not.
        expect(press("AltLeft", { altKey: true })).toBe(true);
        expect(press("AltLeft")).toBe(true);
        expect(press("AltRight", { altKey: true })).toBe(true);
    });

    test("Escape and F12 stay the browser's", () => {
        expect(press("Escape")).toBe(false);
        expect(press("F12")).toBe(false);
    });

    test("combinations stay the browser's", () => {
        expect(press("KeyR", { ctrlKey: true })).toBe(false);
        expect(press("F5", { ctrlKey: true })).toBe(false);
        expect(press("F4", { altKey: true })).toBe(false);
        expect(press("KeyR", { metaKey: true })).toBe(false);
    });
});
