import { disconnectApartment } from "./apartment-dispatch";
import type { Process } from '../process';
import type { HleComServer, HleComClass } from './hle-com-server';
import { comApartments } from './apartment';

const registrations = new WeakMap<Process, Map<string, { server: HleComServer; definition: HleComClass }>>();
/** Class activation stays process-local without importing COM implementations into the loader. */
export function registerHleComServer(process: Process, server: HleComServer, classes: readonly HleComClass[]): void {
    let entries = registrations.get(process);
    if (!entries) registrations.set(process, entries = new Map());
    for (const definition of classes) entries.set(definition.clsid.toLowerCase(), { server, definition });
}
export function lookupHleComClass(process: Process, clsid: string) {
    return registrations.get(process)?.get(clsid.toLowerCase());
}

/** All exported COM/OLE/WinRT leave APIs share the same final-apartment policy. */
export function leaveComApartment(process: Process, threadId: number, ole = false): void {
    const initialized = comApartments.hasApartments();
    if (ole) comApartments.leaveOle(threadId); else comApartments.leave(threadId);
    if (!comApartments.model(threadId)) disconnectApartment(process, threadId);
    if (initialized && !comApartments.hasApartments()) releaseHleComServerLoads(process);
}

/** Final apartment teardown releases only COM's ownership, never imports/LoadLibrary. */
export function releaseHleComServerLoads(process: Process, reset = false): void {
    for (const server of hleComServers(process)) {
        if (reset) server.releaseLoaderReference(); else server.releaseUnusedLoaderReference();
    }
}

function hleComServers(process: Process): HleComServer[] {
    return [...new Set([...registrations.get(process)?.values() ?? []].map(entry => entry.server))];
}

export function captureHleComServerLoads(process: Process): string[] {
    return [...new Set(hleComServers(process).filter(server => server.holdsLoaderReference).map(server => server.descriptor.name))].sort();
}

export function restoreHleComServerLoads(process: Process, modules: readonly string[]): void {
    const servers = hleComServers(process);
    for (const module of modules) {
        if (!servers.some(server => server.descriptor.name === module)) {
            throw new Error(`ole32: COM held ${module} loaded for an activated class, but this session registers no COM server for it`);
        }
    }
    const held = new Set(modules);
    for (const server of servers) {
        if (!held.has(server.descriptor.name)) server.releaseLoaderReference();
        else if (!server.acquireLoaderReference(false)) {
            throw new Error(`ole32: COM held ${server.descriptor.name} loaded for an activated class, but this session cannot load it`);
        }
    }
}
