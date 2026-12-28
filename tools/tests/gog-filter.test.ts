import { expect, test } from "bun:test";
import { isGogJunk } from "@bottleship/repack/gog-filter";

test("the store's own records stay out of a bundle", () => {
    for (const name of [
        "goggame-1234567890.info", "goggame-1234567890.script", "goggame-1234567890.hashdb",
        "goggame-1234567890.ico", "gog.ico", "webcache.zip", "webcache/index.html", "__redist/DirectX/dxsetup.exe",
    ]) expect(isGogJunk(name), name).toBe(true);
});

test("files of the game with similar names stay in", () => {
    for (const name of ["Language.ini", "base/webcache.zip.bak", "icons/game.ico", "data/goggame.hashdb", "redist/readme.txt"]) {
        expect(isGogJunk(name), name).toBe(false);
    }
});