import { expect, test } from "bun:test";
import { shellFileTarget } from "../../src/worker/modules/shell32";

test("ShellExecute resolves file: URLs to the path the shell opens", () => {
    expect(shellFileTarget("file:C:/New Star Tennis.exe")).toBe("C:\\New Star Tennis.exe");
    expect(shellFileTarget("file:///C:/Games/My%20Game/game.exe")).toBe("C:\\Games\\My Game\\game.exe");
    expect(shellFileTarget("file://localhost/C:/a.exe")).toBe("C:\\a.exe");
    expect(shellFileTarget("file:/C|/a.exe")).toBe("C:\\a.exe");
    expect(shellFileTarget("\"C:\\Program Files\\x.exe\"")).toBe("C:\\Program Files\\x.exe");
    expect(shellFileTarget("setup.exe")).toBe("setup.exe");
    expect(shellFileTarget("file:C:/100%done.exe")).toBe("C:\\100%done.exe");
    expect(shellFileTarget("file://C:/a.exe")).toBe("C:\\a.exe");
});

test("ShellExecute rejects file: URLs naming a remote host instead of searching locally", () => {
    expect(shellFileTarget("file://server/share/game.exe")).toBe("");
    expect(shellFileTarget("file://192.168.0.2/share/game.exe")).toBe("");
    expect(shellFileTarget("file:////server/share/game.exe")).toBe("");
    expect(shellFileTarget("file://LOCALHOST/C:/a.exe")).toBe("C:\\a.exe");
    expect(shellFileTarget("file:///C:/Games/game.exe")).toBe("C:\\Games\\game.exe");
});
