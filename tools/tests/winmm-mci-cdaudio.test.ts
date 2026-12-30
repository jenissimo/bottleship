/** `cdaudio` over the virtual drive, with a disc of a data track and two audio tracks. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { virtualCd } from "../../src/worker/core/audio/virtual-cd";
import { silentMp3 } from "./helpers/mci-files";
import { MCI_WINDOW, MciRig } from "./helpers/mci-rig";

const OPEN = 0x803, STATUS = 0x814, SET = 0x80d, PLAY = 0x806;
const TMSF = 10;

describe("MCI cdaudio with a disc", () => {
    let rig: MciRig;
    beforeEach(() => { rig = new MciRig({ "track02.mp3": silentMp3(800), "track03.mp3": silentMp3(400) }); });
    afterEach(() => rig.dispose());

    const ask = async (line: string): Promise<string> => {
        const { error, value } = await rig.text(line);
        expect(error).toBe(0);
        return value;
    };

    test("tracks, lengths and positions in every time format", async () => {
        await ask("open cdaudio");
        expect(await ask("status cdaudio number of tracks")).toBe("3");
        expect(await ask("status cdaudio type track 1")).toBe("other");
        expect(await ask("status cdaudio type track 2")).toBe("audio");
        expect(await ask("status cdaudio time format")).toBe("msf");
        expect(await ask("status cdaudio length track 2")).toBe("00:20:64");
        await ask("set cdaudio time format tmsf");
        expect(await ask("status cdaudio position track 3")).toBe("03:00:00:00");
        // Programs build a TMSF position from this length.
        expect(await ask("status cdaudio length track 3")).toBe("00:10:32");
        await ask("set cdaudio time format ms");
        expect(await ask("status cdaudio length track 3")).toBe("10425");
        expect((await rig.text("status cdaudio length track 4")).error).toBe(282);
        expect((await rig.text("status cdaudio volume")).error).toBe(290);
    });

    test("a track plays to its end, a stop aborts, and another owner of the drive supersedes", async () => {
        await ask("open cdaudio alias cd");
        await ask("set cd time format tmsf");
        await ask("play cd from 3 notify");
        expect(await ask("status cd mode")).toBe("playing");
        await rig.run(5000);
        expect(rig.notes).toEqual([]);
        expect(await ask("status cd current track")).toBe("3");
        await rig.run(8000);
        expect(rig.notes.splice(0)).toEqual([[MCI_WINDOW, 1, 1]]);
        await ask("play cd from 2 to 3 notify");
        await ask("stop cd");
        expect(rig.notes.splice(0)).toEqual([[MCI_WINDOW, 4, 1]]);
        await ask("play cd from 2 notify");
        virtualCd().play(0, 0);
        expect(rig.notes.splice(0)).toEqual([[MCI_WINDOW, 2, 1]]);
        // The play is not this device's any more, so closing it leaves the drive alone.
        await ask("close cd");
        expect(virtualCd().getMode()).toBe("playing");
        expect(rig.notes).toEqual([]);
    });

    test("the structures, and a drive letter as the element", async () => {
        const open = await rig.command(0, OPEN, 0x3200, [0, 516, "E:", 0]);
        expect([open.error, open.block[0]]).toEqual([0, 1]);
        expect((await rig.command(1, SET, 0x400, [TMSF])).error).toBe(0);
        expect(await rig.command(1, STATUS, 0x110, [0, 1, 2])).toMatchObject({ error: 0, block: [20 << 8 | 64 << 16, 1, 2, 0, 0] });
        expect((await rig.command(1, PLAY, 0xd, [2, 3])).error).toBe(0);
        expect(virtualCd().getMode()).toBe("playing");
        expect((await rig.text("open f: type cdaudio alias second")).error).toBe(291);
        expect((await rig.command(1, SET, 0x100)).error).toBe(0);
        expect(rig.notes).toEqual([[MCI_WINDOW, 4, 1]]);
    });
});
