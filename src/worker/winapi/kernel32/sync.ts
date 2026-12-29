/** Events, mutexes, semaphores and the waits for them. */
import { WAIT_FAILED } from "../../core/scheduler/types";
import {
    ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_FILENAME_EXCED_RANGE, ERROR_INVALID_HANDLE, ERROR_INVALID_PARAMETER,
    ERROR_NO_SYSTEM_RESOURCES, ERROR_NOACCESS, ERROR_NOT_OWNER, ERROR_TOO_MANY_POSTS,
} from "../../core/thunking/thunk-errors";
import { namedObjects, sessionName, type NamedObjectKind, type NamedObjectSpec } from "../../modules/kernel32/named-objects";
import { ansiAndWide, fail, readHandle, readText, type Guest, type GuestMemory, type SharedExports } from "../guest";
import { applyInheritance, markInheritable } from "./security-attributes";

const MAX_PATH = 260;
const MAXIMUM_WAIT_OBJECTS = 64;
const CREATE_EVENT_MANUAL_RESET = 1, CREATE_EVENT_INITIAL_SET = 2;
const CREATE_MUTEX_INITIAL_OWNER = 1;

/** Undefined for a name that is too long. As in Wine, MAX_PATH is the limit of the A functions only. */
function readName(memory: GuestMemory, name: number, wide: boolean): string | undefined {
    const given = name ? readText(memory, name, wide, wide ? undefined : MAX_PATH) : "";
    return given && sessionName(given);
}

/** Opens the object that has the name already, or makes a new one. */
function create(guest: Guest, attributes: number, pName: number, wide: boolean, spec: Omit<NamedObjectSpec, "name">, make: () => number): number {
    const name = readName(guest.memory, pName, wide);
    if (name === undefined) return fail(guest, ERROR_FILENAME_EXCED_RANGE);
    return name ? namedObjects.whole(() => createWithName(guest, attributes, name, spec, make)) : createWithName(guest, attributes, "", spec, make);
}

function createWithName(guest: Guest, attributes: number, name: string, spec: Omit<NamedObjectSpec, "name">, make: () => number): number {
    if (name) {
        const existing = namedObjects.acquire(spec.kind, name);
        // A second instance of a program recognizes itself by this error.
        if (existing !== undefined) return fail(guest, ERROR_ALREADY_EXISTS, existing);
        if (namedObjects.isTaken(name)) return fail(guest, ERROR_INVALID_HANDLE);
    }
    const handle = make();
    if (!handle) return fail(guest, ERROR_NO_SYSTEM_RESOURCES);
    applyInheritance(guest.memory, handle, attributes);
    if (name) namedObjects.register(spec.kind, name, handle, spec);
    guest.kernel.setLastError(0);
    return handle;
}

function open(guest: Guest, kind: NamedObjectKind, inherit: number, pName: number, wide: boolean): number {
    if (!pName) return fail(guest, ERROR_INVALID_PARAMETER);
    const name = readName(guest.memory, pName, wide);
    if (name === undefined) return fail(guest, ERROR_FILENAME_EXCED_RANGE);
    const handle = namedObjects.whole(() => namedObjects.acquire(kind, name));
    if (handle === undefined) return fail(guest, namedObjects.isTaken(name) ? ERROR_INVALID_HANDLE : ERROR_FILE_NOT_FOUND);
    if (inherit) markInheritable(handle);
    return handle;
}

const createEvent = (guest: Guest, attributes: number, manualReset: boolean, initialState: boolean, name: number, wide: boolean): number =>
    create(guest, attributes, name, wide, { kind: "event", manualReset, initialState }, () => guest.kernel.createEvent(manualReset, initialState));

const createMutex = (guest: Guest, attributes: number, owned: boolean, name: number, wide: boolean): number =>
    create(guest, attributes, name, wide, { kind: "mutex" }, () => guest.kernel.createMutex(owned));

function createSemaphore(guest: Guest, attributes: number, initialCount: number, maximumCount: number, name: number, wide: boolean): number {
    if (maximumCount <= 0 || initialCount < 0 || initialCount > maximumCount) return fail(guest, ERROR_INVALID_PARAMETER);
    return create(guest, attributes, name, wide, { kind: "semaphore", initialCount, maximumCount },
        () => guest.kernel.createSemaphore(initialCount, maximumCount));
}

export const setEvent = (guest: Guest, event: number): number => guest.kernel.setEvent(event) ? 1 : fail(guest, ERROR_INVALID_HANDLE);
export const resetEvent = (guest: Guest, event: number): number => guest.kernel.resetEvent(event) ? 1 : fail(guest, ERROR_INVALID_HANDLE);

function releaseMutex(guest: Guest, mutex: number): number {
    const { kernel } = guest;
    if (kernel.releaseMutex(mutex)) return 1;
    return fail(guest, kernel.syncObjects.kindOf(mutex) === "mutex" ? ERROR_NOT_OWNER : ERROR_INVALID_HANDLE);
}

function releaseSemaphore(guest: Guest, semaphore: number, count: number, previousCount: number): number {
    const { memory, kernel } = guest;
    if (count <= 0) return fail(guest, ERROR_INVALID_PARAMETER);
    const result = kernel.releaseSemaphore(semaphore, count);
    if (!result.ok) return fail(guest, kernel.syncObjects.kindOf(semaphore) === "semaphore" ? ERROR_TOO_MANY_POSTS : ERROR_INVALID_HANDLE);
    if (previousCount) memory.setU32(previousCount, result.previousCount);
    return 1;
}

function waitForMultipleObjects(guest: Guest, count: number, pHandles: number, all: number, timeoutMs: number, alertable: number): number {
    const { memory } = guest;
    if (count === 0 || count > MAXIMUM_WAIT_OBJECTS) return fail(guest, ERROR_INVALID_PARAMETER, WAIT_FAILED);
    if (!memory.readable(pHandles, count * memory.pointerSize)) return fail(guest, ERROR_NOACCESS, WAIT_FAILED);
    const handles: number[] = [];
    for (let i = 0; i < count; i++) handles.push(readHandle(memory, pHandles + i * memory.pointerSize));
    return guest.wait(handles, all !== 0, timeoutMs, alertable !== 0);
}

/** Handles here carry no access rights, so the access masks have nothing to narrow. */
export const SYNC_EXPORTS: SharedExports = {
    ...ansiAndWide("CreateEvent", "puup:h", wide => (guest, attributes, manual, initial, name) =>
        createEvent(guest, attributes, manual !== 0, initial !== 0, name, wide)),
    ...ansiAndWide("CreateEventEx", "ppuu:h", wide => (guest, attributes, name, flags) =>
        createEvent(guest, attributes, (flags & CREATE_EVENT_MANUAL_RESET) !== 0, (flags & CREATE_EVENT_INITIAL_SET) !== 0, name, wide)),
    ...ansiAndWide("OpenEvent", "uup:h", wide => (guest, _access, inherit, name) => open(guest, "event", inherit, name, wide)),
    PulseEvent: ["h:u", (guest, event) => guest.kernel.pulseEvent(event) ? 1 : fail(guest, ERROR_INVALID_HANDLE)],

    ...ansiAndWide("CreateMutex", "pup:h", wide => (guest, attributes, owned, name) => createMutex(guest, attributes, owned !== 0, name, wide)),
    ...ansiAndWide("CreateMutexEx", "ppuu:h", wide => (guest, attributes, name, flags) =>
        createMutex(guest, attributes, (flags & CREATE_MUTEX_INITIAL_OWNER) !== 0, name, wide)),
    ...ansiAndWide("OpenMutex", "uup:h", wide => (guest, _access, inherit, name) => open(guest, "mutex", inherit, name, wide)),
    ReleaseMutex: ["h:u", releaseMutex],

    ...ansiAndWide("CreateSemaphore", "piip:h", wide => (guest, attributes, initial, maximum, name) =>
        createSemaphore(guest, attributes, initial, maximum, name, wide)),
    ...ansiAndWide("CreateSemaphoreEx", "piipuu:h", wide => (guest, attributes, initial, maximum, name) =>
        createSemaphore(guest, attributes, initial, maximum, name, wide)),
    ...ansiAndWide("OpenSemaphore", "uup:h", wide => (guest, _access, inherit, name) => open(guest, "semaphore", inherit, name, wide)),
    ReleaseSemaphore: ["hip:u", releaseSemaphore],

    WaitForSingleObject: ["hu:u", (guest, handle, timeoutMs) => guest.wait([handle], false, timeoutMs, false)],
    WaitForSingleObjectEx: ["huu:u", (guest, handle, timeoutMs, alertable) => guest.wait([handle], false, timeoutMs, alertable !== 0)],
    WaitForMultipleObjects: ["upuu:u", (guest, count, handles, all, timeoutMs) => waitForMultipleObjects(guest, count, handles, all, timeoutMs, 0)],
    WaitForMultipleObjectsEx: ["upuuu:u", waitForMultipleObjects],
};
