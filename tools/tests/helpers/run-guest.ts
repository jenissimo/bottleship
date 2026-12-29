/**
 * Runs the guest until `done`. A slice is a piece of wall-clock time, so a busy host needs more of them
 * for the same work: the limit only ends a guest that never gets there.
 */
export function runGuest(cpu: { main_loop(): unknown }, done: () => boolean): void {
    for (let slice = 0; slice < 1000 && !done(); slice++) cpu.main_loop();
}