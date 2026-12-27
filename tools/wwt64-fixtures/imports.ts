import { basename } from "node:path";
import { createHash } from "node:crypto";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { installD3D1x } from "../../src/worker/wwt/win64/d3d";
import { installWin64Desktop } from "../../src/worker/wwt/win64/desktop";
import { installWin64Modules } from "../../src/worker/wwt/win64/modules";
import { mapPe64 } from "../../src/worker/wwt/win64/pe64";

// Resolve the real export tables without executing the guest or touching host services.
function unavailable<T extends object>(): T {
    return new Proxy({} as T, { get: (_, key) => { throw new Error("Service used in static audit: " + String(key)); } });
}

if (!process.argv[2]) throw new Error("Expected one or more PE32+ executable paths");
const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
for (const path of process.argv.slice(2)) {
    const file = await Bun.file(path).bytes();
    const mapped = mapPe64(file);
    const machine = new Win64Machine(compiler, { memory64: false, guestMiB: 16 });
    installD3D1x(machine.imports, machine.memory, unavailable());
    installWin64Desktop(machine, { windowManager: unavailable(), inputManager: unavailable() });
    installWin64Modules(machine, file, path);
    const missing = new Map<string, (string | number)[]>();
    let resolved = 0;
    for (const { dll, symbol } of mapped.imports) {
        if (machine.imports.resolve(dll, symbol)) {
            ++resolved;
            continue;
        }
        if (!missing.has(dll)) missing.set(dll, []);
        missing.get(dll)!.push(symbol);
    }
    console.log(JSON.stringify({
        name: basename(path), sha256: createHash("sha256").update(file).digest("hex"),
        preferredBase: "0x" + mapped.baseAddress.toString(16), entry: "0x" + mapped.entryPoint.toString(16),
        total: mapped.imports.length, resolved, missing: Object.fromEntries(missing),
    }));
    if (missing.size) process.exitCode = 1;
}
