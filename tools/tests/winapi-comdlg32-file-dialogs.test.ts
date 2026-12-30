/**
 * The file dialogs for both ABIs. The answers are those of Windows 11 with dialogs of the Explorer style,
 * and of the old style where a test says so. The names are typed as a user types them.
 * https://learn.microsoft.com/en-us/windows/win32/api/commdlg/ns-commdlg-openfilenamew
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { answerFileDialog, pendingMessageBoxes, resetMessageBoxes, resolveMessageBox, type FileDialogState } from "../../src/worker/runtime/dialog-bridge";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { guestRigs, type GuestRig, type Peer, type Script } from "./helpers/both-abis";
import { mountShipped } from "./helpers/shipped-files";

const READONLY = 1, OVERWRITEPROMPT = 2, HIDEREADONLY = 4, NOCHANGEDIR = 8, MULTI = 0x200, DIFFERENT = 0x400, PATHMUSTEXIST = 0x800;
const FILEMUSTEXIST = 0x1000, EXPLORER = 0x80000;
const BUFFERTOOSMALL = 0x3003;

const SHIPPED = { "one.txt": [1], "two.txt": [2], "noext": [3], "a.b.dat": [4], "Sub Dir/deep.txt": [5], "Sub Dir/x y.txt": [6] };
const FILTERS = "Text\0*.txt\0Data\0*.dat;*.bin\0";

interface Options {
    save?: boolean; wide?: boolean; flags?: number; extension?: string; initial?: string; directory?: string; caption?: string;
    filters?: string; index?: number; room?: number; titleRoom?: number; size?: number;
}

describe("file dialogs", () => {
    const { navigator, self: worker } = globalThis as unknown as { navigator: unknown; self: unknown };
    let games = 0, files: VirtualFileSystem, sent: Record<string, any>[];
    beforeEach(async () => {
        installFakeOpfs();
        files = await mountShipped("test:file-dialogs-" + ++games, SHIPPED);
        sent = [];
        (globalThis as unknown as { self: unknown }).self = { postMessage: (message: Record<string, unknown>) => { sent.push(message); } };
    });
    afterEach(resetMessageBoxes);
    afterAll(() => { Object.assign(globalThis, { navigator, self: worker }); });

    describe.each(guestRigs())("%s", (_abi, create) => {
        let rig: GuestRig;
        beforeEach(() => { rig = create(files); });

        const bytes = (text: string, wide: boolean) => [...text, "\0"].flatMap(char => wide ? [char.charCodeAt(0) & 255, char.charCodeAt(0) >> 8] : char.charCodeAt(0));
        const texts = (address: number, wide: boolean, room: number): string => {
            const units = Array.from({ length: room }, (_, i) => wide ? rig.memory.u16(address + 2 * i) : rig.memory.u8(address + i));
            return String.fromCharCode(...units);
        };

        /** The thread that waits for the dialog, and what it has afterwards. */
        async function open({ save = false, wide = true, flags = EXPLORER, extension, initial = "", directory, caption, filters, index = 0, room = 100, titleRoom = 20, size }: Options = {}) {
            const large = rig.memory.pointerSize === 8, structure = rig.data(large ? 152 : 88), at = (small: number, big: number) => structure + (large ? big : small);
            const unit = wide ? 2 : 1, file = rig.data(Math.max(room, 40) * unit), title = rig.data(40 * unit);
            const point = (address: number, text: string | undefined) => { if (text !== undefined) rig.memory.setPointer(address, rig.data(bytes(text, wide))); };
            for (let i = 0; i < room * unit; ++i) rig.memory.data().setUint8(file + i, 0xcc);
            bytes(initial, wide).forEach((byte, i) => rig.memory.data().setUint8(file + i, byte));
            for (let i = 0; i < 40 * unit; ++i) rig.memory.data().setUint8(title + i, 0xcc);
            rig.memory.setU32(structure, size ?? (large ? 136 : 76));
            point(at(12, 24), filters);
            rig.memory.setU32(at(24, 44), index);
            rig.memory.setPointer(at(28, 48), file);
            rig.memory.setU32(at(32, 56), room);
            rig.memory.setPointer(at(36, 64), title);
            rig.memory.setU32(at(40, 72), titleRoom);
            point(at(44, 80), directory);
            point(at(48, 88), caption);
            rig.memory.setU32(at(52, 96), flags);
            point(at(60, 104), extension);
            const errors: number[] = [];
            const peer: Peer = rig.thread(function* (): Script {
                const result = yield [`Get${save ? "Save" : "Open"}FileName${wide ? "W" : "A"}`, structure];
                errors.push(yield ["CommDlgExtendedError"]);
                return result;
            }());
            await rig.settle();
            const id: number | undefined = sent.findLast(({ type }) => type === "show_file_dialog")?.id;
            return {
                structure, id, view: sent.find(message => message.type === "show_file_dialog" && message.id === id),
                /** What the user types, and what the page shows then. Undefined when the dialog is over. */
                async type(name: string | null, more: { index?: number; replace?: boolean } = {}): Promise<FileDialogState | undefined> {
                    const before = sent.length;
                    answerFileDialog(id!, name === null ? null : { name, index: more.index ?? Math.max(1, index), replace: more.replace ?? false });
                    await rig.settle();
                    const last = sent.slice(before).at(-1);
                    return last?.type === "file_dialog_state" ? last.state : undefined;
                },
                async answer() {
                    const { memory } = rig, offsets = at(56, 100);
                    return {
                        result: await peer.result(), error: errors[0], file: texts(file, wide, room).split(/[\xcc\ucccc]/)[0]!, title: texts(title, wide, 20).split(/[\xcc\ucccc]/)[0]!,
                        offset: memory.u16(offsets), extension: memory.u16(offsets + 2), index: memory.u32(at(24, 44)), flags: memory.u32(at(52, 96)) & ~EXPLORER,
                    };
                },
            };
        }
        /** A dialog that ends with the first name. */
        async function choose(name: string, options: Options = {}, more: { index?: number; replace?: boolean } = {}) {
            const dialog = await open(options);
            expect(await dialog.type(name, more)).toBeUndefined();
            return dialog.answer();
        }

        test.each([["W", true], ["A", false]])("GetOpenFileName%s gives the path, the title and where its parts begin", async (_suffix, wide) => {
            expect(await choose("one.txt", { wide })).toEqual({
                result: 1, error: 0, file: "C:\\one.txt\0", title: "one.txt\0", offset: 3, extension: 7, index: 0, flags: 0,
            });
            expect(await choose("noext", { wide })).toMatchObject({ file: "C:\\noext\0", offset: 3, extension: 0 });
            expect(await choose("Sub Dir\\deep.txt", { wide })).toMatchObject({ file: "C:\\Sub Dir\\deep.txt\0", title: "deep.txt\0", offset: 11, extension: 16 });
        });

        test("the page gets what the program asks for", async () => {
            const { view } = await open({ save: true, filters: FILTERS, index: 2, initial: "Sub Dir\\new.dat", caption: "Save the game", flags: EXPLORER | MULTI });
            expect(view).toMatchObject({
                save: true, multiple: true, caption: "Save the game", initial: "new.dat", index: 2,
                filters: [{ label: "Text", pattern: "*.txt" }, { label: "Data", pattern: "*.dat;*.bin" }],
            });
            expect(sent.at(-1)!.state).toEqual({ directory: "C:\\Sub Dir", entries: expect.arrayContaining([{ name: "deep.txt", dir: false }, { name: "x y.txt", dir: false }]) });
            expect((await open()).view).toMatchObject({ save: false, multiple: false, caption: "Open", initial: "", index: 1, filters: [] });
            expect((await open({ save: true })).view).toMatchObject({ caption: "Save As" });
            expect(sent.at(-1)!.state.entries).toContainEqual({ name: "Sub Dir", dir: true });
        });

        test("a mask in place of a name is the filter of a program without filters", async () => {
            expect((await open({ initial: "*.txt" })).view).toMatchObject({ initial: "", filters: [{ label: "*.txt", pattern: "*.txt" }] });
            expect((await open({ initial: "*.txt", filters: FILTERS })).view).toMatchObject({ initial: "", filters: [{ label: "Text" }, { label: "Data" }] });
        });

        test("where it begins: the folder of the name, then the given one, then the current one", async () => {
            const begins = async (options: Options) => { await open(options); return sent.at(-1)!.state.directory; };
            expect(await begins({ directory: "C:\\Sub Dir" })).toBe("C:\\Sub Dir");
            expect(await begins({ directory: "C:\\Sub Dir", initial: "C:\\x.txt" })).toBe("C:\\");
            expect(await begins({ directory: "C:\\No" })).toBe("C:\\");
            files.setCurrentDirectory("C:\\Sub Dir");
            expect(await begins({})).toBe("C:\\Sub Dir");
        });

        test.each<[string, string, Options, string, number]>([
            ["one", "a name without an extension gets the default one", {}, "one.txt", 0],
            ["missing", "also when there is no such file", {}, "missing.txt", 0],
            ["noext", "unless there is a file of that name", {}, "noext", DIFFERENT],
            ["noext", "which holds for saving too", { save: true }, "noext", DIFFERENT],
            ["new.b", "an unknown extension belongs to the name", { save: true }, "new.b.txt", 0],
            ["one.TXT", "the default extension is known in any case", {}, "one.TXT", 0],
            ["a.b.dat", "the file has another extension", {}, "a.b.dat", DIFFERENT],
            ["one", "that of the filter goes first", { filters: FILTERS, index: 2 }, "one.dat", DIFFERENT],
            ["fresh", "also in place of an empty one", { save: true, filters: FILTERS, index: 2, extension: "" }, "fresh.dat", DIFFERENT],
            ["new.bin", "all extensions of all filters are known", { save: true, filters: FILTERS, index: 1 }, "new.bin", DIFFERENT],
            ["new.b", "any extension fits when all files are shown", { save: true, filters: "All\0*.*\0", index: 1 }, "new.b", DIFFERENT],
            ["new", "and the default one is added", { save: true, filters: "All\0*.*\0", index: 1 }, "new.txt", 0],
            ["new", "a mask can have more than an extension", { save: true, filters: "B\0x*.b;*.c\0", index: 1 }, "new.b", DIFFERENT],
        ])("default extension: %s, %s", async (name, _what, options, file, flags) => {
            expect(await choose(name, { extension: "txt", ...options })).toMatchObject({ result: 1, file: `C:\\${file}\0`, title: `${file}\0`, flags });
        });

        test("without a default extension the name stays, and nothing is different", async () => {
            expect(await choose("one", { filters: FILTERS, index: 1, flags: EXPLORER | DIFFERENT })).toMatchObject({ file: "C:\\one\0", extension: 0, flags: 0 });
        });

        test("the filter that is on at the end is told, and a wrong one is set right", async () => {
            expect(await choose("one.txt", { filters: FILTERS }, { index: 2 })).toMatchObject({ index: 2 });
            expect((await open({ filters: FILTERS, index: 9 })).view).toMatchObject({ index: 2 });
            expect((await open({ filters: FILTERS })).view).toMatchObject({ index: 1 });
            expect(await choose("one.txt", { index: 7 })).toMatchObject({ index: 7 });
        });

        test("the read-only mark stays unless its box is hidden", async () => {
            expect(await choose("one.txt", { flags: EXPLORER | READONLY })).toMatchObject({ flags: READONLY });
            expect(await choose("one.txt", { flags: EXPLORER | READONLY | HIDEREADONLY })).toMatchObject({ flags: HIDEREADONLY });
        });

        test("the current directory goes along unless the program forbids it", async () => {
            await choose("Sub Dir\\deep.txt", { flags: EXPLORER | NOCHANGEDIR });
            expect(files.currentDir).toBe("C:\\");
            await choose("Sub Dir\\deep.txt");
            expect(files.currentDir).toBe("C:\\Sub Dir\\");
        });

        test("a cancelled dialog is no error and changes nothing", async () => {
            const dialog = await open({ filters: FILTERS, index: 2, initial: "two.txt", flags: EXPLORER | READONLY | DIFFERENT });
            await dialog.type(null);
            expect(await dialog.answer()).toEqual({
                result: 0, error: 0, file: "two.txt\0", title: "", offset: 0, extension: 0, index: 2, flags: READONLY | DIFFERENT,
            });
        });

        test("a folder is opened, and names go on from there", async () => {
            const dialog = await open({ directory: "C:\\Sub Dir" });
            expect(await dialog.type("..")).toMatchObject({ directory: "C:\\" });
            expect(await dialog.type("Sub Dir")).toMatchObject({ directory: "C:\\Sub Dir" });
            expect(await dialog.type("deep.txt")).toBeUndefined();
            expect(await dialog.answer()).toMatchObject({ result: 1, file: "C:\\Sub Dir\\deep.txt\0" });
        });

        test.each(["a<b", "a|b", "a?b", "a*b", "C:\\a:b", "nul", "Sub Dir\\con.txt", "\\\\server\\share\\x", " "])("%p is no name", async name => {
            const dialog = await open();
            expect((await dialog.type(name))?.error).toBeString();
            await dialog.type(null);
            expect(await dialog.answer()).toMatchObject({ result: 0, error: 0 });
        });

        test("a file or a folder that must exist", async () => {
            const file = await open({ flags: EXPLORER | FILEMUSTEXIST });
            expect((await file.type("missing"))?.error).toBeString();
            expect((await file.type("No\\one.txt"))?.error).toBeString();
            expect(await file.type("one.txt")).toBeUndefined();
            const folder = await open({ save: true, flags: EXPLORER | PATHMUSTEXIST });
            expect((await folder.type("No\\one.txt"))?.error).toBeString();
            expect(await folder.type("missing")).toBeUndefined();
        });

        test("a file that would be lost is asked for", async () => {
            const dialog = await open({ save: true, flags: EXPLORER | OVERWRITEPROMPT, extension: "txt" });
            expect(await dialog.type("one")).toEqual({ overwrite: "one.txt" });
            expect(await dialog.type("one", { replace: true })).toBeUndefined();
            expect(await dialog.answer()).toMatchObject({ result: 1, file: "C:\\one.txt\0" });
            expect(await choose("one.txt", { save: true })).toMatchObject({ result: 1 });
        });

        test.each([["W", true], ["A", false]])("a buffer that is too small gets the size it needs: %s", async (_suffix, wide) => {
            expect(await choose("one.txt", { wide, room: 5 })).toMatchObject({ result: 0, error: BUFFERTOOSMALL, title: "one.txt\0", offset: 3, extension: 7 });
            expect((await choose("one.txt", { wide, room: 5 })).file.charCodeAt(0)).toBe(11);
            expect(await choose("one.txt", { wide, room: 10 })).toMatchObject({ result: 0 });
            expect(await choose("one.txt", { wide, room: 11 })).toMatchObject({ result: 1, error: 0, file: "C:\\one.txt\0" });
        });

        test("a title that is too long is cut", async () => {
            expect(await choose("one.txt", { titleRoom: 4 })).toMatchObject({ title: "one\0" });
            expect(await choose("one.txt", { titleRoom: 0 })).toMatchObject({ result: 1, title: "" });
        });

        test("several files: the folder and the names, each with a zero", async () => {
            const flags = EXPLORER | MULTI, both = "\"deep.txt\" \"x y.txt\"";
            expect(await choose(both, { flags, directory: "C:\\Sub Dir" })).toMatchObject({
                result: 1, file: "C:\\Sub Dir\0deep.txt\0x y.txt\0\0", title: "", offset: 11, extension: 0, flags: MULTI,
            });
            files.setCurrentDirectory("C:\\");
            expect(await choose("\"one.txt\" \"two.txt\"", { flags, wide: false })).toMatchObject({ file: "C:\\\0one.txt\0two.txt\0\0", offset: 4 });
            expect(await choose("one.txt", { flags })).toMatchObject({ file: "C:\\one.txt\0\0", title: "one.txt\0", offset: 3, extension: 7 });
            expect((await choose(both, { flags, directory: "C:\\Sub Dir", room: 20 })).file.charCodeAt(0)).toBe(29);
            const dialog = await open({ flags, directory: "C:\\" });
            expect((await dialog.type("\"one.txt\" \"Sub Dir\\deep.txt\""))?.error).toBeString();
            expect((await dialog.type("\"one.txt\" \"Sub Dir\""))?.error).toBeString();
            expect((await dialog.type("\"\""))?.error).toBeString();
        });

        test("several files in the old style: spaces between the names, so none inside of them", async () => {
            expect(await choose("\"one.txt\" \"two.txt\"", { flags: MULTI })).toMatchObject({ file: "C:\\ one.txt two.txt\0", offset: 4 });
            expect(await choose("one.txt", { flags: MULTI })).toMatchObject({ file: "C:\\one.txt\0" });
            const dialog = await open({ flags: MULTI, directory: "C:\\Sub Dir" });
            expect((await dialog.type("\"deep.txt\" \"x y.txt\""))?.error).toBeString();
        });

        test("structures that Windows does not take", async () => {
            const errorOf = async (options: Options) => {
                const before = sent.length, dialog = await open(options), { result, error } = await dialog.answer();
                expect([result, sent.length]).toEqual([0, before]);
                return error;
            };
            const size = rig.memory.pointerSize === 8 ? 136 : 76;
            expect([await errorOf({ size: 0 }), await errorOf({ size: size - 1 }), await errorOf({ size: size + 4 })]).toEqual([1, 1, 1]);
            expect(await errorOf({ room: 0 })).toBe(2);
            expect([await errorOf({ initial: "a<b" }), await errorOf({ initial: "a|b" })]).toEqual([0x3002, 0x3002]);
            expect([rig.call("GetOpenFileNameW", 0), rig.call("CommDlgExtendedError")]).toEqual([0, 2]);
            expect(await choose("one.txt", { size: size + (size === 76 ? 12 : 16) })).toMatchObject({ result: 1 });
        });

        test("the harness sees an open dialog, and any button of it means Cancel", async () => {
            const dialog = await open({ caption: "Load" });
            expect(pendingMessageBoxes()).toMatchObject([{ id: dialog.id, caption: "Load", fileDialog: true }]);
            resolveMessageBox(dialog.id!, 1);
            await rig.settle();
            expect(sent.at(-1)).toEqual({ type: "message_box_closed", id: dialog.id });
            expect([await dialog.answer(), pendingMessageBoxes()]).toMatchObject([{ result: 0, error: 0 }, []]);
        });

        test.each<[string, number, number, string]>([
            ["C:\\Games\\level.sav", 60, 0, "level.sav"], ["level.sav", 60, 0, "level.sav"], ["C:\\Games\\", 60, 0, "Games"], ["a/b.x", 60, 0, "a/b.x"],
            ["C:\\", 60, -1, ""], ["", 60, -10, ""], ["C:\\x\\ab.cd", 5, 6, ""], ["C:\\x\\ab.cd", 6, 0, "ab.cd"], ["C:\\x\\ab.cd", 0, 6, ""],
        ])("GetFileTitle(%p) with room for %i", (path, room, result, title) => {
            for (const wide of [true, false]) {
                const buffer = rig.data(120), name = `GetFileTitle${wide ? "W" : "A"}`;
                expect([rig.call(name, rig.data(bytes(path, wide)), buffer, room) | 0, texts(buffer, wide, 20).split("\0")[0]]).toEqual([result, title]);
                expect(rig.call(name, 0, buffer, room) | 0).toBe(-10);
            }
        });
    });
});
