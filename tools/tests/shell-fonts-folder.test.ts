import { describe, expect, test } from "bun:test";
import { CSIDL_FONTS, specialFolderPath } from "../../src/worker/runtime/filesystem/special-folders";

describe("CSIDL_FONTS", () => {
    test("names the folder fonts are installed into, not the drive root", () => {
        expect(specialFolderPath(CSIDL_FONTS)).toBe("C:\\Windows\\Fonts");
        expect(specialFolderPath(0x8000 | CSIDL_FONTS)).toBe("C:\\Windows\\Fonts");
    });
});
