/**
 * What a tab closed at any moment leaves behind: the state of the fake storage after every
 * single change to it, plus the torn halves of each write that is not atomic.
 */
import { FakeDirHandle, FakeFile, FakeFileHandle, installFakeOpfs } from "./fake-opfs";

export interface CrashPoint {
    after: string;
    root: FakeDirHandle;
}

export function cloneDir(dir: FakeDirHandle): FakeDirHandle {
    const copy = new FakeDirHandle(dir.name);
    for (const [name, child] of dir.children) {
        if (child.kind === "directory") {
            copy.children.set(name, cloneDir(child));
            continue;
        }
        const file = new FakeFile(child.file.name);
        file.data = child.file.data.slice();
        file.lastModified = child.file.lastModified;
        copy.children.set(name, new FakeFileHandle(name, file));
    }
    return copy;
}

/** Record every later change to `root`. `stop` ends it and gives the points in order. */
export function recordCrashPoints(root: FakeDirHandle): { points: CrashPoint[]; stop(): void } {
    const points: CrashPoint[] = [{ after: "the start", root: cloneDir(root) }];
    const point = (after: string) => { points.push({ after, root: cloneDir(root) }); };
    const { createSyncAccessHandle, createWritable } = FakeFileHandle.prototype;
    const { getDirectoryHandle, getFileHandle, removeEntry } = FakeDirHandle.prototype;
    const torn = (file: FakeFile, bytes: Uint8Array, at: number, write: () => void, what: string): void => {
        if (bytes.length > 1) {
            const { data, lastModified } = file, half = bytes.length >>> 1;
            const partial = new Uint8Array(Math.max(data.length, at + half));
            partial.set(data);
            partial.set(bytes.subarray(0, half), at);
            file.data = partial;
            point(`half of ${what}`);
            file.data = data;
            file.lastModified = lastModified;
        }
        write();
        point(what);
    };
    FakeFileHandle.prototype.createSyncAccessHandle = async function () {
        const handle = await createSyncAccessHandle.call(this), { file, name } = this;
        const write = handle.write.bind(handle), truncate = handle.truncate.bind(handle);
        handle.write = (bytes: Uint8Array, options: { at: number }) => {
            let written = 0;
            torn(file, bytes, options.at, () => { written = write(bytes, options); }, `writing ${bytes.length} bytes to ${name} at ${options.at}`);
            return written;
        };
        handle.truncate = (size: number) => {
            const changes = file.data.length !== size;
            truncate(size);
            if (changes) point(`truncating ${name} to ${size}`);
        };
        return handle;
    };
    FakeFileHandle.prototype.createWritable = async function (options) {
        const writable = await createWritable.call(this, options), close = writable.close.bind(writable);
        writable.close = async () => { await close(); point(`closing the stream of ${this.name}`); };
        return writable;
    };
    FakeDirHandle.prototype.getFileHandle = async function (name, options) {
        const creates = !!options?.create && !this.children.has(name);
        const handle = await getFileHandle.call(this, name, options);
        if (creates) point(`creating ${name}`);
        return handle;
    };
    FakeDirHandle.prototype.getDirectoryHandle = async function (name, options) {
        const creates = !!options?.create && !this.children.has(name);
        const handle = await getDirectoryHandle.call(this, name, options);
        if (creates) point(`creating the directory ${name}`);
        return handle;
    };
    FakeDirHandle.prototype.removeEntry = async function (name, options) {
        await removeEntry.call(this, name, options);
        point(`removing ${name}`);
    };
    return {
        points,
        stop() {
            Object.assign(FakeFileHandle.prototype, { createSyncAccessHandle, createWritable });
            Object.assign(FakeDirHandle.prototype, { getDirectoryHandle, getFileHandle, removeEntry });
        },
    };
}

/** Make `root` the storage of the next mount. The point itself stays as it was. */
export function restoreCrashPoint(point: CrashPoint): FakeDirHandle {
    const root = installFakeOpfs();
    root.children = cloneDir(point.root).children;
    return root;
}
