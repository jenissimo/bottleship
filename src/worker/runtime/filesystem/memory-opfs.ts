type Node = MemoryFile | MemoryFolder;
type Bytes = Uint8Array<ArrayBuffer>;
type WriteCommand = { type: "write" | "seek" | "truncate"; data?: unknown; position?: number; size?: number };

const failure = (name: string, text = name): DOMException => new DOMException(text, name);

function checkedName(name: string): string {
    if (typeof name !== "string" || !name || name === "." || name === ".." || /[/\\]/.test(name)) throw new TypeError("Name is not allowed");
    return name;
}

function viewOf(source: BufferSource): Uint8Array {
    return ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source);
}

async function bytesOf(data: unknown): Promise<Uint8Array> {
    if (typeof data === "string") return new TextEncoder().encode(data);
    if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
    return viewOf(data as BufferSource);
}

class Content {
    bytes: Bytes = new Uint8Array(0);
    length = 0;
    modified = Date.now();
    locked = false;

    private reserve(size: number): void {
        if (size <= this.bytes.length) return;
        const grown = new Uint8Array(Math.max(size, Math.min(this.bytes.length * 2, this.bytes.length + 0x1000000), 256));
        grown.set(this.bytes.subarray(0, this.length));
        this.bytes = grown;
    }

    truncate(size: number): void {
        if (size > this.length) this.reserve(size);
        else this.bytes.fill(0, size, this.length);
        this.length = size;
        this.modified = Date.now();
    }

    write(source: Uint8Array, at: number): void {
        this.reserve(at + source.length);
        this.bytes.set(source, at);
        this.length = Math.max(this.length, at + source.length);
        this.modified = Date.now();
    }
}

class MemoryAccessHandle {
    private cursor = 0;
    private open = true;

    constructor(private readonly content: Content) {}

    private live(): Content {
        if (!this.open) throw failure("InvalidStateError", "access handle is closed");
        return this.content;
    }

    read(target: BufferSource, options?: { at?: number }): number {
        const content = this.live();
        const out = viewOf(target);
        const at = options?.at ?? this.cursor;
        const count = Math.max(0, Math.min(out.length, content.length - at));
        if (count) out.set(content.bytes.subarray(at, at + count));
        this.cursor = at + count;
        return count;
    }

    write(source: BufferSource, options?: { at?: number }): number {
        const content = this.live();
        const input = viewOf(source);
        const at = options?.at ?? this.cursor;
        content.write(input, at);
        this.cursor = at + input.length;
        return input.length;
    }

    getSize(): number { return this.live().length; }

    truncate(size: number): void {
        this.live().truncate(size);
        this.cursor = Math.min(this.cursor, size);
    }

    flush(): void { this.live(); }

    close(): void {
        if (!this.open) return;
        this.open = false;
        this.content.locked = false;
    }
}

class MemoryFile {
    readonly kind = "file";
    readonly content = new Content();

    constructor(public name: string, private parent: MemoryFolder) {}

    async isSameEntry(other: unknown): Promise<boolean> { return other === this; }

    async getFile(): Promise<File> {
        return new File([this.content.bytes.slice(0, this.content.length)], this.name, { lastModified: this.content.modified });
    }

    async createSyncAccessHandle(): Promise<MemoryAccessHandle> {
        if (this.content.locked) throw failure("NoModificationAllowedError", "file is locked");
        this.content.locked = true;
        return new MemoryAccessHandle(this.content);
    }

    async createWritable(options?: { keepExistingData?: boolean }): Promise<WritableStream> {
        if (this.content.locked) throw failure("NoModificationAllowedError", "file is locked");
        const target = this.content;
        const staged = new Content();
        if (options?.keepExistingData) staged.write(target.bytes.slice(0, target.length), 0);
        let cursor = 0;
        const apply = async (chunk: unknown): Promise<void> => {
            const plain = typeof chunk === "object" && chunk !== null && "type" in chunk && !(chunk instanceof Blob) && !ArrayBuffer.isView(chunk);
            const command = plain ? chunk as WriteCommand : { type: "write", data: chunk } as WriteCommand;
            if (command.type === "seek") { cursor = command.position ?? 0; return; }
            if (command.type === "truncate") {
                staged.truncate(command.size ?? 0);
                cursor = Math.min(cursor, staged.length);
                return;
            }
            if (command.position !== undefined) cursor = command.position;
            const bytes = await bytesOf(command.data);
            staged.write(bytes, cursor);
            cursor += bytes.length;
        };
        const stream = new WritableStream({
            write: apply,
            close: () => {
                target.bytes = staged.bytes;
                target.length = staged.length;
                target.modified = Date.now();
            },
        });
        const send = async (chunk: unknown): Promise<void> => {
            const writer = stream.getWriter();
            try { await writer.write(chunk); } finally { writer.releaseLock(); }
        };
        return Object.assign(stream, {
            write: send,
            seek: (position: number) => send({ type: "seek", position }),
            truncate: (size: number) => send({ type: "truncate", size }),
        });
    }

    async move(target: string | MemoryFolder, name?: string): Promise<void> {
        const folder = typeof target === "string" ? this.parent : target;
        const next = checkedName(typeof target === "string" ? target : name ?? this.name);
        if (this.content.locked) throw failure("NoModificationAllowedError", "file is locked");
        this.parent.children.delete(this.name);
        this.name = next;
        this.parent = folder;
        folder.children.set(next, this);
    }
}

export class MemoryFolder {
    readonly kind = "directory";
    readonly children = new Map<string, Node>();

    constructor(readonly name = "") {}

    async isSameEntry(other: unknown): Promise<boolean> { return other === this; }

    private child(name: string, kind: Node["kind"], create: boolean | undefined): Node {
        const found = this.children.get(checkedName(name));
        if (found) {
            if (found.kind !== kind) throw failure("TypeMismatchError", name);
            return found;
        }
        if (!create) throw failure("NotFoundError", name);
        const made = kind === "file" ? new MemoryFile(name, this) : new MemoryFolder(name);
        this.children.set(name, made);
        return made;
    }

    async getFileHandle(name: string, options?: { create?: boolean }): Promise<MemoryFile> {
        return this.child(name, "file", options?.create) as MemoryFile;
    }

    async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MemoryFolder> {
        return this.child(name, "directory", options?.create) as MemoryFolder;
    }

    async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
        const found = this.children.get(checkedName(name));
        if (!found) throw failure("NotFoundError", name);
        if (found.kind === "directory" && found.children.size && !options?.recursive) throw failure("InvalidModificationError", name);
        if (found.kind === "file" && found.content.locked) throw failure("NoModificationAllowedError", name);
        this.children.delete(name);
    }

    async resolve(target: Node): Promise<string[] | null> {
        if (target === this) return [];
        for (const [name, node] of this.children) {
            if (node === target) return [name];
            const below = node.kind === "directory" ? await node.resolve(target) : null;
            if (below) return [name, ...below];
        }
        return null;
    }

    async *entries(): AsyncGenerator<[string, Node]> { yield* [...this.children]; }
    async *keys(): AsyncGenerator<string> { yield* [...this.children.keys()]; }
    async *values(): AsyncGenerator<Node> { yield* [...this.children.values()]; }
    [Symbol.asyncIterator](): AsyncGenerator<[string, Node]> { return this.entries(); }
}

// @transient(browser storage access is a property of the page, not of the guest session)
let blocked = false;
export const persistentStorageBlocked = (): boolean => blocked;

export async function keepFilesInMemoryWhenBlocked(storage: Pick<StorageManager, "getDirectory"> | undefined): Promise<boolean> {
    if (!storage?.getDirectory) return false;
    try {
        await storage.getDirectory();
        return false;
    } catch (error) {
        if ((error as DOMException)?.name !== "SecurityError") return false;
    }
    const root = new MemoryFolder();
    Object.defineProperty(storage, "getDirectory", { configurable: true, value: async () => root });
    blocked = true;
    return true;
}
