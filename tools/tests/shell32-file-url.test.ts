import { expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { shellFileTarget, shellImagePath, shellLaunchImage } from "../../src/worker/modules/shell32";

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

test("a rooted file: URL keeps the root of the drive the shell is working on", () => {
    const system = { executablePath: "C:\\Games\\launcher.exe", resolveImagePath: (f: string, d: string) => System.prototype.resolveImagePath.call({ executablePath: "C:\\Games\\launcher.exe" }, f, d) };
    expect(shellImagePath(system, "file:///tools/game.exe", "")).toBe("C:\\tools\\game.exe");
    expect(shellImagePath(system, "file://localhost/tools/game.exe", "D:\\Work")).toBe("D:\\tools\\game.exe");
    expect(shellImagePath(system, "file:///E:/tools/game.exe", "")).toBe("E:\\tools\\game.exe");
    expect(shellImagePath(system, "game.exe", "")).toBe("C:\\Games\\game.exe");
    expect(shellImagePath(system, "file://server/share/game.exe", "")).toBe("");
});

test("ShellExecute finds a file named relative to a relative or NULL directory", () => {
    const executablePath = "C:\\Games\\launcher.exe";
    const files = new Set(["C:\\Games\\Sub\\game.exe", "C:\\Games\\tool.exe"]);
    const system = {
        executablePath,
        resolveImagePath: (f: string, d: string) => System.prototype.resolveImagePath.call({ executablePath }, f, d),
        fileSystem: {
            currentDir: "C:\\Games\\Sub\\",
            resolvePath: (p: string) => "C:\\Games\\" + p,
            fileExists: (p: string) => files.has(p),
        },
    };
    expect(shellLaunchImage(system, "game.exe", "Sub").imagePath).toBe("C:\\Games\\Sub\\game.exe");
    expect(shellLaunchImage(system, "game.exe", "").imagePath).toBe("C:\\Games\\Sub\\game.exe");
    expect(shellLaunchImage(system, "tool.exe", "").imagePath).toBe("C:\\Games\\tool.exe");

    // An absolute directory is the caller's own spelling: resolvePath would move D:\ to the CD folder.
    for (const directory of ["D:\\", "\"D:\\\"", "D:/"]) {
        expect(shellLaunchImage(system, "setup.exe", directory))
            .toEqual({ imagePath: "D:\\setup.exe", currentDirectory: "D:\\" });
    }
});
