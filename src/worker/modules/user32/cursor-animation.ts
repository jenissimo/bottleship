import type { CursorAnimation, IconPicture } from '../../winapi/user32/icon-image';

// By the user object of the cursor, whose own pixels are the first picture.
// @transient(a cursor of a loaded state stands still on its first picture)
const animations = new WeakMap<object, CursorAnimation>();
// @transient(shows the next picture of the cursor on the screen)
let timer: ReturnType<typeof setTimeout> | undefined;

export function animateCursor(cursor: object, animation: CursorAnimation): void {
    animations.set(cursor, animation);
}

export const cursorAnimationOf = (cursor: object): CursorAnimation | undefined => animations.get(cursor);

export function stopCursor(): void {
    clearTimeout(timer);
}

/** `cursor` is on the screen now. Its pictures follow each other until the next call. */
export function playCursor(cursor: object, show: (picture: IconPicture) => void): void {
    stopCursor();
    const animation = animations.get(cursor);
    if (!animation) return;
    const { pictures, steps } = animation;
    let step = 0;
    const wait = () => {
        timer = setTimeout(() => {
            const before = steps[step]!.picture;
            step = (step + 1) % steps.length;
            if (steps[step]!.picture !== before) show(pictures[steps[step]!.picture]!);
            wait();
        }, steps[step]!.ms);
    };
    wait();
}
