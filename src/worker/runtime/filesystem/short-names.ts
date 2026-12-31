/** Stable 8.3 aliases for immutable ROM siblings. Reserve literal names first. */
export function romAliases(names: readonly string[]) {
    const short = new Map<string, string>(), long = new Map<string, string>();
    const used = new Set(names.map(s => s.toUpperCase()));
    const next = new Map<string, number>();
    const clean = (s: string) => s.replace(/[ .]/g, "").replace(/[^A-Z0-9!#$%&'()@^_`{}~-]/g, "_");
    for (const name of [...names].sort()) {
        const key = name.toUpperCase();
        if (short.has(key) || /^[A-Z0-9!#$%&'()@^_`{}~-]{1,8}(\.[A-Z0-9!#$%&'()@^_`{}~-]{1,3})?$/.test(key)) continue;
        const dot = key.lastIndexOf(".");
        const base = clean(dot > 0 ? key.slice(0, dot) : key).slice(0, 6) || "_";
        const ext = dot > 0 ? clean(key.slice(dot + 1)).slice(0, 3) : "";
        const group = base + "." + ext;
        let n = next.get(group) ?? 1, alias: string;
        do {
            const tail = "~" + n++;
            alias = base.slice(0, 8 - tail.length) + tail + (ext ? "." + ext : "");
        } while (used.has(alias));
        next.set(group, n);
        used.add(alias);
        long.set(alias, name);
        short.set(key, alias);
    }
    return { short, long };
}
