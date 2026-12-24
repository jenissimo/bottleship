import { bytesToBase64 } from '../harness/cmds/screen';

const PICTURE_WIDTH = 320;
const PICTURE_TIMEOUT_MS = 2000;

/** A small JPEG of the screen as a data URL, for showing the slot to the player. */
export async function slotPicture(captureScreen: () => Promise<Blob | null>): Promise<string | null> {
    const screen = await captureScreen();
    if (!screen) return null;
    const image = await createImageBitmap(screen);
    try {
        const width = Math.min(PICTURE_WIDTH, image.width);
        const canvas = new OffscreenCanvas(width, Math.max(1, Math.round(image.height * width / image.width)));
        const g = canvas.getContext('2d');
        if (!g) return null;
        g.imageSmoothingQuality = 'high';
        g.drawImage(image, 0, 0, canvas.width, canvas.height);
        const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
        return `data:image/jpeg;base64,${bytesToBase64(new Uint8Array(await jpeg.arrayBuffer()))}`;
    } finally {
        image.close();
    }
}

/** A save is worth more than its picture: a picture that fails or takes too long is left out, with the reason. */
export async function pictureOrNothing(
    take: () => Promise<string | null>, onSkipped: (why: string) => void, timeoutMs = PICTURE_TIMEOUT_MS,
): Promise<string | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no picture after ${timeoutMs} ms`)), timeoutMs);
    });
    try {
        return await Promise.race([take(), late]) ?? undefined;
    } catch (e) {
        onSkipped(e instanceof Error ? e.message : String(e));
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}
