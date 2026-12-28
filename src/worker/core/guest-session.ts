import type { QuitSource } from "../runtime/windowing/message-queue";

export interface GuestExecution {
    currentThreadId(): number;
    pause(): void;
    resume(): void;
}

export interface Amd64Session<Status> extends GuestExecution {
    readonly quit: QuitSource;
    status(): Status;
    dispose(): void;
    drainFiles(): Promise<void>;
}

/** The i386 machine stays parked while another guest owns the worker. An outgoing
 * session keeps ownership until its last file operation has left the old mount. */
export class GuestSessions<Status> {
    private owner: Amd64Session<Status> | null = null;
    private closing?: Promise<void>;
    private epoch = 0;

    constructor(private readonly i386: GuestExecution) {}

    get active(): GuestExecution { return this.owner ?? this.i386; }
    get amd64(): Amd64Session<Status> | null { return this.owner; }
    get generation(): number { return this.epoch; }

    enter(session: Amd64Session<Status>): void {
        if (this.owner || this.closing) throw new Error("Guest session still active");
        ++this.epoch;
        this.owner = session;
    }

    close(): Promise<void> {
        if (this.closing) return this.closing;
        ++this.epoch;
        const owner = this.owner;
        if (!owner) return Promise.resolve();
        owner.dispose();
        return this.closing = owner.drainFiles().then(() => {
            this.owner = null;
            this.closing = undefined;
        });
    }
}
