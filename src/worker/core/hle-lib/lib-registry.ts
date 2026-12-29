/**
 * Registry of static-library HLE descriptors.
 *
 * Library modules (libs/<id>/index.ts) call `libRegistry.register(() => descriptor)`
 * at import time (libs/index.ts imports them all). The manager enumerates all
 * registered descriptors when a PE module is loaded.
 *
 * A function, because a descriptor's own imports lead back to libs/index.ts: when the
 * descriptor is what gets loaded first, it does not exist yet at its registration.
 */

import type { LibDescriptor } from './types';

class LibRegistry {
    private descriptors = new Map<string, LibDescriptor>();
    private pending: Array<() => LibDescriptor> = [];

    register(descriptor: () => LibDescriptor): void {
        this.pending.push(descriptor);
    }

    private add(descriptor: LibDescriptor): void {
        if (this.descriptors.has(descriptor.id)) {
            console.warn(
                `[HLE-lib] Descriptor '${descriptor.id}' already registered — replacing`);
        }
        this.descriptors.set(descriptor.id, descriptor);
    }

    getAll(): LibDescriptor[] {
        for (const descriptor of this.pending.splice(0)) this.add(descriptor());
        return Array.from(this.descriptors.values());
    }
}

export const libRegistry = new LibRegistry();
