import type { Process } from "../core/process";
import { installComVtable, type InstallComVtableOptions } from "../core/com/install-com-vtable";

export class AutomationTables {
    private readonly interfaces = new Map<string, () => InstallComVtableOptions>();
    private readonly addresses = new Map<string, number>();

    define(process: Process, name: string, options: () => InstallComVtableOptions): () => number {
        this.interfaces.set(name, options);
        return () => {
            const known = this.addresses.get(name);
            if (known) return known;
            const table = installComVtable(process, options());
            if (!table) return 0;
            this.addresses.set(name, table.vtableAddr);
            return table.vtableAddr;
        };
    }

    reset(): void {
        this.addresses.clear();
    }

    capture(): [string, number][] {
        return [...this.addresses];
    }

    restore(process: Process, saved: [string, number][]): void {
        const restored = new Map<string, number>();
        for (const [name, address] of saved) {
            const options = this.interfaces.get(name);
            if (!options || restored.has(name) || !Number.isInteger(address) || address <= 0 ||
                address >= process.getCurrentMemory().length || address % 4 ||
                !installComVtable(process, { ...options(), existingVtableAddr: address })) {
                throw new Error(`oleaut32: invalid saved table ${name}`);
            }
            restored.set(name, address);
        }
        this.addresses.clear();
        for (const [name, address] of restored) this.addresses.set(name, address);
    }
}
