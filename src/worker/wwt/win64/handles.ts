/** Kernel handles are scoped to a single process. Pseudo handles have no table entry. */
export class Win64Handles {
    private next = 0x400n;
    private readonly objects = new Map<bigint, { kind: string; data: unknown; close?: () => void }>();

    create(kind: string, data: unknown, close?: () => void): bigint {
        const h = this.next;
        this.next += 4n;
        this.objects.set(h, { kind, data, close });
        return h;
    }

    get<T>(h: bigint, kind: string): T | undefined {
        const item = this.objects.get(h);
        return item?.kind === kind ? item.data as T : undefined;
    }

    close(h: bigint): boolean {
        const item = this.objects.get(h);
        if (!item) return false;
        this.objects.delete(h);
        item.close?.();
        return true;
    }

    dispose(): void {
        for (const handle of this.objects.keys()) this.close(handle);
    }

    get count() { return this.objects.size; }
}
