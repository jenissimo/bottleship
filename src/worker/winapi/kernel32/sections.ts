/**
 * Sections, which Windows calls file mappings: memory that a program shares under a handle or a name, and files
 * in memory. Views of one section show the same bytes here because they are places in one block of memory.
 *
 * A file has as many blocks as its views need, since a small view of a large file must not load all of it.
 * A block of its own gets a view that no block contains, so two views can show different copies of the same
 * bytes of a large file. Such a copy sees what the other one has changed when that is written to the file.
 */
import { LogCategory, Logger } from "../../core/logger";
import { namedObjects } from "../../modules/kernel32/named-objects";
import type { MappedFiles, VfsFileHandle, VirtualFileSystem } from "../../runtime/filesystem/vfs";
import { CaptureRefusal } from "../../savestate/object-codecs";
import type { CaptureContext, RestoreContext } from "../../savestate/participant";
import {
    DISK_FULL, FILE_NOT_FOUND, GENERIC_READ, GENERIC_WRITE, NOT_ENOUGH_MEMORY, OPEN_EXISTING, SHARING_VIOLATION, storageError,
} from "./file-guest";
import { SHARE_WRITE, type Opening } from "./file-sharing";

export const INVALID_ADDRESS = 487, USER_MAPPED_FILE = 1224;

/** Views begin at multiples of GRANULARITY, in memory and in the section. */
export const PAGE = 0x1000, GRANULARITY = 0x10000;
/** Where the memory of the system begins, by the size of a pointer. */
export const LAST_ADDRESS = { 4: 0x7fff0000, 8: 0x7fffffff0000 } as const;
export const pageEnd = (size: number): number => Math.ceil(size / PAGE) * PAGE;

const PAGE_NOACCESS = 1, PAGE_READONLY = 2, PAGE_READWRITE = 4, PAGE_WRITECOPY = 8, PAGE_EXECUTE = 0x10;
const PAGE_EXECUTE_READ = 0x20, PAGE_EXECUTE_READWRITE = 0x40, PAGE_EXECUTE_WRITECOPY = 0x80;
export const isWritable = (protection: number): boolean => (protection & (PAGE_READWRITE | PAGE_EXECUTE_READWRITE)) !== 0;
export const isExecutable = (protection: number): boolean => protection >= PAGE_EXECUTE;
export const isPrivate = (protection: number): boolean => (protection & (PAGE_WRITECOPY | PAGE_EXECUTE_WRITECOPY)) !== 0;

/** Whether a section with the protection `given` can have a view with `wanted`. For a view and VirtualProtect the rule is the same. */
export function allows(given: number, wanted: number): boolean {
    let all = PAGE_NOACCESS;
    if (given !== PAGE_NOACCESS) all |= PAGE_READONLY | PAGE_WRITECOPY;
    if (isWritable(given)) all |= PAGE_READWRITE;
    if (isExecutable(given)) all |= PAGE_EXECUTE | PAGE_EXECUTE_READ | PAGE_EXECUTE_WRITECOPY;
    if (given === PAGE_EXECUTE_READWRITE) all |= PAGE_EXECUTE_READWRITE;
    return (all & wanted) !== 0;
}

/** The bits of an access to a view. The access to a section has the first three as well: SECTION_QUERY, _MAP_WRITE and _MAP_READ. */
export const COPY = 1, WRITE = 2, READ = 4, EXECUTE = 0x20;
export const SECTION_EXECUTE = 8;
const GENERIC_EXECUTE = 0x20000000, GENERIC_ALL = 0x10000000, MAXIMUM_ALLOWED = 0x02000000, SECTION_ALL_ACCESS = 0x000f001f;

/** What a handle may do that OpenFileMapping or DuplicateHandle makes with the access. */
export function sectionRights(access: number): number {
    let rights = access & SECTION_ALL_ACCESS;
    if (access & (GENERIC_ALL | MAXIMUM_ALLOWED)) rights |= SECTION_ALL_ACCESS;
    if (access & (GENERIC_READ | COPY)) rights |= COPY | READ;
    if (access & GENERIC_WRITE) rights |= WRITE;
    if (access & (GENERIC_EXECUTE | EXECUTE)) rights |= SECTION_EXECUTE;
    return rights;
}

/** The protection of a view with the access. */
export function protectionOf(access: number): number {
    const data = access & WRITE ? PAGE_READWRITE : access & READ ? PAGE_READONLY : access & COPY ? PAGE_WRITECOPY : 0;
    return data ? access & EXECUTE ? data << 4 : data : PAGE_NOACCESS;
}

/** A file up to this size is loaded as a whole for its first view, so that all views share it. It costs little more than a small part. */
const WHOLE_FILE = 256 << 10;
const LOAD_BYTES = 1 << 20, FLUSH_BYTES = 256 << 10;

/** Memory of the program for blocks. */
export interface ViewMemory {
    /**
     * Zeroed memory at `address`, or anywhere when that is 0. Returns 0 when there is no room. The program
     * itself commits the pages of `reserved` memory with VirtualAlloc.
     */
    allocate(size: number, address: number, executable: boolean, reserved: boolean): number;
    free(address: number): void;
    /** For this turn only. */
    blockBytes(address: number, size: number): Uint8Array;
    /** The bytes are not those from which code was translated. */
    changed?(address: number, size: number): void;
    /** A view is gone, but not its memory. Takes back what VirtualProtect has done to it. */
    unprotect?(address: number, size: number): void;
}

/** What the sections of a file show, or the only section of memory without a file. */
interface Contents {
    /** Null without a file, and when the file is deleted. Then the blocks have the only copy, and they stay as long as a section. */
    file: VfsFileHandle | null;
    readonly sections: Set<Section>;
    readonly blocks: Block[];
}

interface Block {
    readonly base: number;
    readonly size: number;
    /** Where it begins in the section. */
    readonly offset: number;
    readonly contents: Contents;
    readonly executable: boolean;
    /** Views, and work with the memory that is under way. */
    users: number;
    /** A view may change it, and the file has to hear of that. */
    writable: boolean;
    /** Two halves of a checksum for each page as it is in the file, once the block is writable and loaded. */
    sums?: Int32Array;
    /** Resolves to the error. */
    loading?: Promise<number>;
    flushing?: Promise<number>;
    /** Through which the block writes to the file just now. */
    cursor?: VfsFileHandle;
    /** How often somebody has written to its part of the file. */
    writes: number;
}

export interface View {
    readonly base: number;
    readonly size: number;
    readonly section: Section;
    readonly block: Readonly<Block>;
    readonly protection: number;
}

export class Section {
    readonly kind = "file_mapping";
    contents?: Contents;
    views = 0;
    /** The program has a handle of it. */
    open = true;

    constructor(
        private readonly owner: Sections, readonly size: number, public file: VfsFileHandle | null, readonly protect: number,
        readonly name = "", readonly reserved = false,
    ) {}

    /** The last handle is closed. */
    close(): void {
        this.open = false;
        this.owner.release(this);
    }
}

const nothing = (): Contents => ({ file: null, sections: new Set(), blocks: [] });

/** For pages that are not known to be as in the file. No page has the checksum 0. */
const unknownSums = (size: number): Int32Array => new Int32Array(Math.ceil(size / PAGE) * 2);

/** Puts the checksum of the page that begins at the word `at` into `to`. It tells every change of a single word. */
function checksum(words: Int32Array, at: number, to: Int32Array, page: number): void {
    let a = 0x2f0b4c47, b = 0x5bd1e995;
    for (const end = at + PAGE / 4; at < end; ++at) {
        a = Math.imul(a ^ words[at]!, 0x5bd1e995);
        a = a << 13 | a >>> 19;
        b = Math.imul(b ^ a, 0x1b873593);
        b = b << 17 | b >>> 15;
    }
    to[page * 2] = a;
    to[page * 2 + 1] = b | 1;
}

function padded(bytes: Uint8Array): Uint8Array {
    const all = new Uint8Array(pageEnd(bytes.length));
    all.set(bytes);
    return all;
}

/** The checksums of pages, from the one with the number `page` on. Only a view of an older savestate has less than a whole one. */
function noteSums(bytes: Uint8Array, to: Int32Array, page: number): void {
    const { buffer, byteOffset, length } = bytes.length % PAGE ? padded(bytes) : bytes;
    const words = new Int32Array(buffer, byteOffset, length / 4);
    for (let at = 0; at < words.length; at += PAGE / 4) checksum(words, at, to, page++);
}

export interface SectionState {
    sections: [section: number, contents: number][];
    /** Whether the file has been deleted, for each contents. */
    contents: boolean[];
    /** `sums`: the name of a blob, empty when every page counts as changed, null for a block that no view may change. */
    blocks: [base: number, size: number, offset: number, contents: number, executable: boolean, sums: string | null][];
    views: [base: number, size: number, section: number, block: number, protection: number][];
}

/** The sections of one process. */
export class Sections implements MappedFiles {
    private readonly live = new Set<Section>();
    private readonly names = new Map<string, Section>();
    private readonly byPath = new Map<string, Contents>();
    private readonly views: View[] = [];
    private files?: VirtualFileSystem;
    private readonly found = new Int32Array(2);

    constructor(private readonly memory: ViewMemory) {}

    named(name: string): Section | undefined { return this.names.get(name); }

    /** A view that has all of the range. Several can have the same memory, and the one that begins there is meant. */
    viewAt(address: number, size = 1): View | undefined {
        let found: View | undefined;
        for (const view of this.views) {
            if (found?.base !== address && address >= view.base && address + size <= view.base + view.size) found = view;
        }
        return found;
    }

    /** Whether VirtualProtect can give this protection to a view that has the address. */
    admits(address: number, protection: number): boolean {
        return this.views.some(({ base, size, protection: given }) => address >= base && address < base + size && allows(given, protection));
    }

    /** Whether the memory at `address` belongs to a section, with a view or without. */
    owns(address: number): boolean {
        const has = ({ base, size }: Block): boolean => address >= base && address < base + size;
        return this.viewAt(address) !== undefined || [...this.live].some(({ contents }) => contents!.blocks.some(has));
    }

    private hasViewIn(address: number, size: number): boolean {
        return this.views.some(view => view.base < address + size && view.base + view.size > address);
    }

    /** Counts a new section, whose first handle the program gets now. */
    add(files: VirtualFileSystem, section: Section, contents = section.file ? this.contentsOf(files, section.file) : nothing()): void {
        this.live.add(section);
        contents.sections.add(section);
        section.contents = contents;
        if (!section.name) return;
        this.names.set(section.name, section);
        namedObjects.sections.add(section.name);
    }

    private contentsOf(files: VirtualFileSystem, file: VfsFileHandle): Contents {
        const key = file.path.toLowerCase();
        let contents = this.byPath.get(key);
        if (!contents) this.byPath.set(key, contents = { ...nothing(), file });
        this.files = files;
        files.mapped = this;
        return contents;
    }

    private forget(path: string): void {
        this.byPath.delete(path.toLowerCase());
        if (!this.byPath.size && this.files?.mapped === this) this.files.mapped = null;
    }

    /** Forgets a section that has neither a handle nor a view. */
    release(section: Section): void {
        const { contents, name } = section;
        if (section.open || section.views || !contents) return;
        this.live.delete(section);
        section.contents = undefined;
        contents.sections.delete(section);
        if (this.names.get(name) === section) {
            this.names.delete(name);
            namedObjects.sections.delete(name);
        }
        this.tidy(contents);
    }

    private tidy(contents: Contents): void {
        const { blocks, file, sections } = contents;
        if (file || !sections.size) for (let i = blocks.length - 1; i >= 0; --i) {
            const { users, base } = blocks[i]!;
            if (users) continue;
            blocks.splice(i, 1);
            this.memory.free(base);
        }
        if (file && !sections.size && !blocks.length && this.byPath.get(file.path.toLowerCase()) === contents) this.forget(file.path);
    }

    /** The error that keeps a program from opening a file that a section shows. `cuts`: the opening would cut it off. */
    refusal(path: string, { rights, share }: Opening, cuts: boolean): number {
        const contents = this.byPath.get(path.toLowerCase());
        if (!contents?.sections.size) return 0;
        // Its writers may have closed their handles of the file long ago.
        if (rights && !(share & SHARE_WRITE) && [...contents.sections].some(({ protect }) => isWritable(protect))) return SHARING_VIOLATION;
        return cuts ? USER_MAPPED_FILE : 0;
    }

    isMapped(path: string): boolean { return this.byPath.has(path.toLowerCase()); }

    /**
     * A new view, or the error. `offset` and `address` are multiples of GRANULARITY, and an address of 0 leaves
     * the place to us. The view can be used once `loading` of its block is done.
     */
    map(files: VirtualFileSystem, section: Section, offset: number, size: number, protection: number, address: number): View | number {
        const contents = section.contents!, executable = isExecutable(protection);
        const block = isPrivate(protection) ? this.copy(files, section, contents, offset, size, address, executable)
            : this.find(contents, offset, size, address, executable) ?? this.make(files, section, contents, offset, size, address);
        if (typeof block === "number") return block;
        const view: View = { base: block.base + offset - block.offset, size, section, block, protection };
        this.enter(view, block);
        if (isWritable(protection) && contents.file && !block.writable) {
            block.writable = true;
            if (!block.loading) this.noteAll(block);
        }
        return view;
    }

    private enter(view: View, block: Block): void {
        this.views.push(view);
        ++view.section.views;
        ++block.users;
    }

    /** The block that can show the range, at `address` if that is not 0. */
    private find({ blocks }: Contents, offset: number, size: number, address: number, executable: boolean): Block | undefined {
        return blocks.find(block => {
            if (offset < block.offset || offset + size > block.offset + block.size || (executable && !block.executable)) return false;
            return !address || (address === block.base + offset - block.offset && !this.hasViewIn(address, size));
        });
    }

    private make(
        files: VirtualFileSystem, section: Section, contents: Contents, offset: number, size: number, address: number,
    ): Block | number {
        const executable = isExecutable(section.protect), { file } = contents, failed = address ? INVALID_ADDRESS : NOT_ENOUGH_MEMORY;
        if (!file) {
            if (section.file) return this.lost(section);
            // One place in memory is all that a block can have. While nobody sees it, it can move.
            const whole = pageEnd(section.size), old = contents.blocks.find(({ size }) => size >= whole), at = address && address - offset;
            const base = old?.users || (address && at < GRANULARITY) ? 0 : this.memory.allocate(whole, at, executable, section.reserved && !old);
            if (!base) return failed;
            const block = this.enterBlock(contents, base, whole, 0, executable);
            if (old) {
                this.fill(block, this.memory.blockBytes(old.base, whole));
                contents.blocks.splice(contents.blocks.indexOf(old), 1);
                this.memory.free(old.base);
            }
            return block;
        }
        const whole = pageEnd(files.getFileSize(file.path));
        let start = 0, length = whole, base = 0;
        if (!address && whole >= offset + size && whole <= WHOLE_FILE) {
            base = this.memory.allocate(whole, 0, executable, false);
        }
        if (!base) {
            [start, length] = [offset, size];
            base = this.memory.allocate(size, address, executable, false);
        }
        if (!base) return failed;
        const block = this.enterBlock(contents, base, length, start, executable);
        block.loading = this.load(files, file, block);
        return block;
    }

    /** Memory for one view alone. What others write later does not come to it, not even to pages that it has not changed. */
    private copy(
        files: VirtualFileSystem, section: Section, contents: Contents, offset: number, size: number, address: number, executable: boolean,
    ): Block | number {
        const { file } = contents, source = this.find(contents, offset, size, 0, false);
        if (section.file && !file && !source) return this.lost(section);
        const base = this.memory.allocate(size, address, executable, false);
        if (!base) return address ? INVALID_ADDRESS : NOT_ENOUGH_MEMORY;
        const block = this.enterBlock(nothing(), base, size, offset, executable);
        if (source && !source.loading) this.fill(block, this.memory.blockBytes(source.base + offset - source.offset, size));
        else if (file) block.loading = this.load(files, file, block);
        return block;
    }

    private lost({ file }: Section): number {
        Logger.warn(LogCategory.KERNEL32, `"${file?.path}" is deleted, and no view has kept this part of it`);
        return FILE_NOT_FOUND;
    }

    private enterBlock(contents: Contents, base: number, size: number, offset: number, executable: boolean): Block {
        const block: Block = { base, size, offset, contents, executable, users: 0, writable: false, writes: 0 };
        contents.blocks.push(block);
        return block;
    }

    private fill({ base }: Block, bytes: Uint8Array): void {
        this.memory.blockBytes(base, bytes.length).set(bytes);
        this.memory.changed?.(base, bytes.length);
    }

    private async load(files: VirtualFileSystem, file: VfsFileHandle, block: Block): Promise<number> {
        const { base, size, offset } = block, cursor = files.duplicateHandle(file, offset);
        try {
            for (let at = 0; at < size;) {
                const start = at, length = Math.min(LOAD_BYTES, size - at), { writes } = block;
                const count = await files.readInto(cursor, () => this.memory.blockBytes(base + start, length), 0, length);
                // Somebody has written to the file while it was read. Nobody knows which bytes these are.
                if (block.writes !== writes) files.setPosition(cursor, offset + at, 0);
                else if (count) at += count;
                else break;
            }
            this.memory.changed?.(base, size);
            if (block.writable) this.noteAll(block);
            return 0;
        } catch (error) {
            return storageError(error);
        } finally {
            block.loading = undefined;
        }
    }

    /** The view is gone, and its changes are in the file. Returns the error of writing them. */
    unmap(files: VirtualFileSystem, view: View): number | Promise<number> {
        const { base, size, section, protection } = view, block: Block = view.block, start = base - block.base;
        this.views.splice(this.views.lastIndexOf(view), 1);
        const end = (error: number): number => {
            --section.views;
            --block.users;
            this.tidy(block.contents);
            if (block.contents.blocks.includes(block)) this.memory.unprotect?.(base, size);
            this.release(section);
            return error;
        };
        const flushed = isWritable(protection) ? this.flush(files, block, start, start + size) : 0;
        return typeof flushed === "number" ? end(flushed) : flushed.then(end);
    }

    /** Writes what a view has changed between two addresses to the file. Returns the error. */
    flushView(files: VirtualFileSystem, { block }: View, from: number, to: number): number | Promise<number> {
        return this.flush(files, block, Math.floor((from - block.base) / PAGE) * PAGE, pageEnd(to - block.base));
    }

    /** The program ends, and nobody will unmap its views. */
    async flushAll(files: VirtualFileSystem): Promise<void> {
        await Promise.all([...this.byPath.values()].flatMap(({ blocks }) => blocks).map(block => this.flush(files, block, 0, block.size)));
    }

    /** Writes the changed pages between two places in a block to the file, which never grows by it. Returns the error. */
    private flush(files: VirtualFileSystem, block: Block, from: number, to: number): number | Promise<number> {
        const { contents: { file }, sums, flushing } = block;
        if (!file || !sums) return 0;
        if (flushing) return flushing.then(() => this.flush(files, block, from, to));
        for (let at = from; ;) {
            const run = this.takeChanged(files, file, block, at, to);
            if (!run) return 0;
            const { start, pages, bytes } = run;
            block.cursor = files.duplicateHandle(file, block.offset + start);
            const written = files.writeSync(block.cursor, bytes);
            block.cursor = undefined;
            if (written !== bytes.length) return this.flushLater(files, block, start, to);
            noteSums(pages, sums, start / PAGE);
            at = start + pages.length;
        }
    }

    /** `flush` for a storage that needs time. */
    private flushLater(files: VirtualFileSystem, block: Block, from: number, to: number): Promise<number> {
        const run = async (): Promise<number> => {
            for (let at = from; ;) {
                const { contents: { file }, sums } = block, run = file && sums && this.takeChanged(files, file, block, at, to);
                if (!run) return 0;
                const { start, pages, bytes } = run;
                block.cursor = files.duplicateHandle(file, block.offset + start);
                if (await files.write(block.cursor, bytes) !== bytes.length) return DISK_FULL;
                noteSums(pages, sums, start / PAGE);
                at = start + pages.length;
            }
        };
        ++block.users;
        return block.flushing = run().catch(storageError).then(error => {
            if (error) Logger.warn(LogCategory.KERNEL32, `A view of "${block.contents.file?.path}" could not be written back: error ${error}`);
            block.cursor = block.flushing = undefined;
            --block.users;
            return error;
        });
    }

    /** The next changed pages from `at` on, and those of their bytes that the file has. They are copies, for the program may go on writing. */
    private takeChanged(
        files: VirtualFileSystem, { path }: VfsFileHandle, block: Block, at: number, to: number,
    ): { start: number; pages: Uint8Array; bytes: Uint8Array } | undefined {
        const size = Math.min(block.size, files.getFileSize(path) - block.offset), stop = Math.min(to, size);
        while (at < stop && !this.hasChanged(block, at)) at += PAGE;
        if (at >= stop) return undefined;
        let end = at + PAGE;
        while (end < stop && end - at < FLUSH_BYTES && this.hasChanged(block, end)) end += PAGE;
        const pages = this.memory.blockBytes(block.base + at, Math.min(end, block.size) - at).slice();
        return { start: at, pages, bytes: pages.subarray(0, size - at) };
    }

    /** Whether the page at `at` differs from the file. */
    private hasChanged({ base, size, sums }: Block, at: number, page = this.memory.blockBytes(base + at, Math.min(PAGE, size - at))): boolean {
        const { found } = this, i = at / PAGE * 2;
        noteSums(page, found, 0);
        return found[0] !== sums![i] || found[1] !== sums![i + 1];
    }

    private noteAll(block: Block): void {
        const { base, size } = block, sums = unknownSums(size);
        noteSums(this.memory.blockBytes(base, size), sums, 0);
        block.sums = sums;
    }

    /** MappedFiles: gives a reader what views have changed and not written yet. */
    overlay(path: string, position: number, bytes: Uint8Array): void {
        for (const block of this.byPath.get(path.toLowerCase())?.blocks ?? []) {
            if (!block.sums) continue;
            this.eachPage(block, position, bytes, (page, from, part) => {
                if (this.hasChanged(block, page)) part.set(this.memory.blockBytes(block.base + from, part.length));
            });
        }
    }

    /** MappedFiles: gives views what somebody has written to the file. */
    written(by: VfsFileHandle, position: number, bytes: Uint8Array): void {
        const blocks = this.byPath.get(by.path.toLowerCase())?.blocks ?? [], ours = blocks.some(({ cursor }) => cursor === by);
        for (const block of blocks) {
            if (block.cursor === by) continue;
            this.eachPage(block, position, bytes, (page, from, part) => {
                ++block.writes;
                const { base, size, sums } = block;
                if (sums) {
                    const now = this.memory.blockBytes(base + page, Math.min(PAGE, size - page)).slice(), changed = this.hasChanged(block, page, now);
                    // Blocks write whole pages. One that has changed here too keeps its own bytes and writes them later.
                    if (ours && changed) return;
                    now.set(part, from - page);
                    if (!changed) noteSums(now, sums, page / PAGE);
                }
                this.memory.blockBytes(base + from, part.length).set(part);
                this.memory.changed?.(base + from, part.length);
            });
        }
    }

    /** Cuts bytes of the file at the pages of a block. `page` and `from` count from the beginning of the block. */
    private eachPage({ offset, size }: Block, position: number, bytes: Uint8Array, visit: (page: number, from: number, part: Uint8Array) => void): void {
        const first = position - offset, end = Math.min(size, first + bytes.length);
        for (let from = Math.max(0, first); from < end;) {
            const page = Math.floor(from / PAGE) * PAGE, stop = Math.min(end, page + PAGE);
            visit(page, from, bytes.subarray(from - first, stop - first));
            from = stop;
        }
    }

    /** MappedFiles: the file is deleted, or another one has got its name. */
    gone(path: string): void {
        const contents = this.byPath.get(path.toLowerCase());
        if (!contents) return;
        this.forget(path);
        contents.file = null;
        this.tidy(contents);
    }

    /** `target` is a copy of the file `source`, which is about to go, and has its sections from now on. */
    moved(files: VirtualFileSystem, source: string, target: string): void {
        const contents = this.byPath.get(source.toLowerCase()), file = contents && files.openSync(target, contents.file!.access, OPEN_EXISTING);
        if (!file) return;
        this.byPath.delete(source.toLowerCase());
        this.byPath.set(target.toLowerCase(), contents);
        contents.file = file;
        for (const section of contents.sections) section.file = file;
    }

    /** The process is gone, and its memory with it. */
    clear(): void {
        for (const name of this.names.keys()) namedObjects.sections.delete(name);
        // Their handles may be closed later.
        for (const section of this.live) section.contents = undefined;
        this.live.clear();
        this.names.clear();
        this.byPath.clear();
        this.views.length = 0;
        if (this.files?.mapped === this) this.files.mapped = null;
        this.files = undefined;
    }

    capture(ctx: CaptureContext): SectionState {
        const sections = [...this.live], all = new Set(sections.map(({ contents }) => contents!));
        for (const { block } of this.views) all.add(block.contents);
        const contents = [...all], blocks = contents.flatMap(each => each.blocks);
        if (blocks.some(({ loading, flushing }) => loading || flushing)) throw new CaptureRefusal("a view of a file is being read or written");
        return {
            sections: sections.map(section => [ctx.ref(section, "file mapping"), contents.indexOf(section.contents!)]),
            contents: contents.map(({ file, sections }) => !file && [...sections].some(section => section.file)),
            blocks: blocks.map(({ base, size, offset, contents: of, executable, sums }) =>
                [base, size, offset, contents.indexOf(of), executable, sums ? ctx.blob(new Uint8Array(sums.slice().buffer)) : null]),
            views: this.views.map(({ base, size, section, block, protection }) =>
                [base, size, sections.indexOf(section), blocks.indexOf(block), protection]),
        };
    }

    /** `open`: the objects of all handles. */
    restore(state: SectionState, ctx: RestoreContext, files: VirtualFileSystem, open: ReadonlySet<unknown>): void {
        this.clear();
        const contents: Contents[] = [];
        const sections = state.sections.map(([ref, index]) => {
            const section = ctx.object(ref) as Section;
            section.open = open.has(section);
            this.add(files, section, contents[index] ?? (state.contents[index] ? nothing() : undefined));
            contents[index] = section.contents!;
            return section;
        });
        const blocks = state.blocks.map(([base, size, offset, index, executable, sums]) => {
            const block = this.enterBlock(contents[index] ??= nothing(), base, size, offset, executable);
            block.writable = sums !== null;
            if (sums !== null) block.sums = sums ? new Int32Array(ctx.blob(sums).slice().buffer) : unknownSums(size);
            return block;
        });
        for (const [base, size, section, block, protection] of state.views) {
            this.enter({ base, size, section: sections[section]!, block: blocks[block]!, protection }, blocks[block]!);
        }
        for (const object of open) if (object instanceof Section && !object.contents) this.add(files, object);
    }
}
