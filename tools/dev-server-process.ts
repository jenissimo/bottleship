/** Stop only the process listening on the selected development server port. */
export function stopDevServerListener(devUrl: string): void {
    // By PID via the listening socket — matching 'vite' on the command line kills every
    // Vite on the machine, including other agents' and other checkouts'.
    const port = new URL(devUrl).port || "5174";
    if (process.platform !== "win32") {
        try {
            const pids = Bun.spawnSync(["lsof", "-ti", `tcp:${port}`, "-sTCP:LISTEN"]).stdout.toString().split(/\s+/).filter(Boolean);
            if (pids.length > 0) Bun.spawnSync(["kill", ...pids]);
        } catch (error) {
            console.warn(`[ensureVite] Could not stop the listener on port ${port}: ${String(error)}`);
        }
        return;
    }
    // netstat, not PowerShell's Get-NetTCPConnection: that goes through WMI and can block
    // this synchronous call for many seconds on a loaded machine.
    const pids = new Set<number>();
    try {
        for (const row of Bun.spawnSync(["netstat", "-ano"]).stdout.toString().split("\n")) {
            const [proto, local, remote, , pid] = row.trim().split(/\s+/);
            // The State column is localized; a listening row is the one with no remote port.
            if (proto === "TCP" && local?.endsWith(`:${port}`) && remote?.endsWith(":0") && Number(pid) > 0) pids.add(Number(pid));
        }
    } catch (error) {
        console.warn(`[ensureVite] Could not stop the listener on port ${port}: ${String(error)}`);
        return;
    }
    for (const pid of pids) {
        try { process.kill(pid); } catch { /* Exited, or not ours to stop. */ }
    }
}
