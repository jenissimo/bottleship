/**
 * Named kernel-object registry (mutex / event / semaphore).
 *
 * Windows named synchronization objects live in the object namespace as long as
 * at least one open handle references them. Create/Open calls each open a handle
 * (a reference); CloseHandle closes one. When the last handle to a named object
 * is closed, the name is released so a subsequent Open* fails with
 * ERROR_FILE_NOT_FOUND and a subsequent Create* makes a *fresh* object.
 *
 * The emulator uses a single canonical handle value per name (Create-existing /
 * Open return the same handle), so this registry tracks a reference COUNT per
 * name rather than a distinct handle per reference. CloseHandle (file-io.ts)
 * consults `releaseByHandle` before unregistering the underlying kernel object:
 * while references remain the object is kept alive; at zero it is destroyed and
 * the name is freed. This restores correct named-object lifetime semantics
 * (single-instance detection, named IPC) that a plain name-to-handle Map broke by
 * leaving stale entries behind after CloseHandle.
 */

const KINDS = ['event', 'mutex', 'semaphore'] as const;
export type NamedObjectKind = typeof KINDS[number];

/** The name of an object without the directory of the session, which is where a name without one is. */
export const sessionName = (name: string): string => name.startsWith('Local\\') ? name.slice(6) : name;

export type ReleaseResult = 'not-named' | 'still-open' | 'destroyed';

/** Create-time shape of a named object, kept so the name can be re-materialized in a
 *  fresh process (see `snapshot`). Unset fields take the kind's Win32 default. */
export interface NamedObjectSpec {
    kind: NamedObjectKind;
    name: string;
    manualReset?: boolean;
    initialState?: boolean;
    initialCount?: number;
    maximumCount?: number;
}

interface NamedEntry extends NamedObjectSpec {
    handle: number;
    refCount: number;
}

/** The names of all processes of the session. */
export interface SessionNames {
    /** Runs `step` while no other process creates or opens a name. */
    whole<T>(step: () => T): T;
    kindOf(name: string): NamedObjectKind | undefined;
    /** A new handle of this process for the object that has the name. */
    open(name: string): { handle: number } & Omit<NamedObjectSpec, 'kind' | 'name'> | undefined;
    publish(handle: number, name: string): void;
}

class NamedObjectRegistry {
    // @transient(a savestate does not cover several processes)
    private session: SessionNames | null = null;

    /** From now on the names here are those of the session. Null: this process is alone. */
    join(session: SessionNames | null): void {
        this.session = session;
        if (session) for (const { handle, name } of this.byKey.values()) session.publish(handle, name);
    }

    /** A name that is looked up and then made has to be free all the time in between. */
    whole<T>(step: () => T): T { return this.session ? this.session.whole(step) : step(); }

    // key = `${kind}\0${name}` so the three object types keep independent
    // name lookups (OpenMutex must not resolve an event of the same name).
    private byKey = new Map<string, NamedEntry>();
    // Reverse index: every handle value that currently references a named entry.
    private byHandle = new Map<number, NamedEntry>();

    /** The names of file mappings, which take part in the namespace but not in the counting of handles. */
    readonly sections = new Set<string>();

    private keyOf(kind: NamedObjectKind, name: string): string {
        return `${kind}\0${name}`;
    }

    /** Objects of all kinds share one namespace, so a taken name makes Create* and Open* of another kind fail. */
    isTaken(name: string): boolean {
        return this.sections.has(name) || KINDS.some(kind => this.byKey.has(this.keyOf(kind, name))) || this.session?.kindOf(name) !== undefined;
    }

    /** Peek an existing entry without changing its refcount. */
    peek(kind: NamedObjectKind, name: string): number | undefined {
        return this.byKey.get(this.keyOf(kind, name))?.handle;
    }

    /**
     * Acquire an already-existing named object (Create* on an existing name, or
     * Open*). Increments the reference count and returns the canonical handle,
     * or undefined if no such named object exists.
     */
    acquire(kind: NamedObjectKind, name: string): number | undefined {
        const entry = this.byKey.get(this.keyOf(kind, name));
        if (!entry) return this.openInSession(kind, name);
        entry.refCount++;
        return entry.handle;
    }

    private openInSession(kind: NamedObjectKind, name: string): number | undefined {
        const opened = this.session?.kindOf(name) === kind ? this.session.open(name) : undefined;
        if (!opened) return undefined;
        this.enter({ ...opened, kind, name, refCount: 1 });
        return opened.handle;
    }

    /**
     * Register a freshly-created named object with an initial reference count of 1.
     * Caller must have already confirmed (via peek/acquire) that the name is free.
     */
    register(
        kind: NamedObjectKind, name: string, handle: number,
        spec?: Omit<NamedObjectSpec, 'kind' | 'name'>,
    ): void {
        this.enter({ ...spec, kind, name, handle: handle >>> 0, refCount: 1 });
        this.session?.publish(handle >>> 0, name);
    }

    private enter(entry: NamedEntry): void {
        this.byKey.set(this.keyOf(entry.kind, entry.name), entry);
        this.byHandle.set(entry.handle, entry);
    }

    /**
     * Every name currently live in the namespace, with the shape it was created with.
     *
     * For the image that replaces this one in the same worker (adoptNamedObjects). Processes that
     * run at the same time have one table of names (session-objects.ts).
     */
    snapshot(): NamedObjectSpec[] {
        return [...this.byKey.values()].map(({ handle: _h, refCount: _r, ...spec }) => ({ ...spec }));
    }

    /** Whether a handle currently references a named object. */
    isNamedHandle(handle: number): boolean {
        return this.byHandle.has(handle >>> 0);
    }

    /**
     * Release one reference to whatever named object `handle` refers to
     * (CloseHandle). Returns:
     *   'not-named'  → handle is not a named sync object (caller unregisters normally)
     *   'still-open' → references remain; the underlying object must be kept alive
     *   'destroyed'  → last reference closed; name freed, caller destroys the object
     */
    releaseByHandle(handle: number): ReleaseResult {
        const h = handle >>> 0;
        const entry = this.byHandle.get(h);
        if (!entry) return 'not-named';
        entry.refCount--;
        if (entry.refCount > 0) return 'still-open';
        this.byKey.delete(this.keyOf(entry.kind, entry.name));
        this.byHandle.delete(h);
        return 'destroyed';
    }

    /** The value has left the handle table, however often the name was open: the next object may get it. */
    forget(handle: number): void {
        const entry = this.byHandle.get(handle >>> 0);
        if (!entry) return;
        this.byKey.delete(this.keyOf(entry.kind, entry.name));
        this.byHandle.delete(entry.handle);
    }

    /** Drop all named-object bookkeeping (process teardown / reset). */
    reset(): void {
        this.byKey.clear();
        this.byHandle.clear();
    }

    captureState(): Array<NamedObjectSpec & { handle: number; refCount: number }> {
        return [...this.byKey.values()].map(e => ({ ...e }));
    }

    restoreState(entries: ReadonlyArray<NamedObjectSpec & { handle: number; refCount: number }>): void {
        this.reset();
        for (const saved of entries) {
            const entry: NamedEntry = { ...saved, name: sessionName(saved.name) };
            this.byKey.set(this.keyOf(entry.kind, entry.name), entry);
            this.byHandle.set(entry.handle >>> 0, entry);
        }
    }
}

// @participant(kernel32)
export const namedObjects = new NamedObjectRegistry();

/**
 * Re-materialize names a still-running process published, in the process that replaces it.
 *
 * One process hosts one image here, so a launcher starting the game is served by restarting
 * on that image — but on real Windows the launcher is still running while the game does its
 * startup checks, and the game can see the launcher's names. That handshake ("you were
 * started by the launcher", a named mutex the launcher holds for its lifetime) is a standard
 * Win32 pattern, and without the names the game refuses to run.
 *
 * Each adopted name gets one reference standing in for the launcher's still-open handle, so
 * the child closing its own handle does NOT free the name — which is what a live parent does.
 * A mutex is adopted UNOWNED: ownership belongs to a thread of a process we do not host, and
 * an owner that can never release is a deadlock, not a fidelity gain.
 */
export const adoptNamedObjects = (
    specs: readonly NamedObjectSpec[],
    create: {
        event: (manualReset: boolean, initialState: boolean) => number;
        mutex: () => number;
        semaphore: (initialCount: number, maximumCount: number) => number;
    },
): number => {
    let adopted = 0;
    for (const spec of specs) {
        if (!spec?.name || namedObjects.peek(spec.kind, spec.name) !== undefined) continue;
        let handle: number;
        switch (spec.kind) {
            case 'event': handle = create.event(!!spec.manualReset, !!spec.initialState); break;
            case 'mutex': handle = create.mutex(); break;
            case 'semaphore': handle = create.semaphore(spec.initialCount ?? 0, spec.maximumCount ?? 1); break;
            default: continue;
        }
        if (!handle) continue;
        const { kind, name, ...rest } = spec;
        namedObjects.register(kind, name, handle, rest);
        adopted++;
    }
    return adopted;
};
