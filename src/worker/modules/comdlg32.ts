/**
 * COMDLG32.dll - Common Dialog Box Library
 *
 * The file dialogs are those of winapi/comdlg32. The other ones return FALSE, as if the user had cancelled them.
 */

import { IModule } from "../core/module";
import { Process } from "../core/process";
import { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../core/logger";
import { System } from "../core/system";
import type { VirtualFileSystem } from "../runtime/filesystem/vfs";
import { FILE_DIALOG_EXPORTS, type DialogGuest } from "../winapi/comdlg32/file-dialog";
import { exports32, Guest32 } from "../winapi/guest32";
import { savestateParticipants, savestatesEnabled, stateKeys, type FieldPolicy } from "../savestate/participant";
import { CaptureRefusal } from "../savestate/object-codecs";
import type { SaveValue } from "../savestate/value-codec";

export const COMDLG32_FIELDS = {
    name: 'transient', exports: 'host', lastError: 'save',
} as const satisfies Record<string, FieldPolicy>;

export interface Comdlg32State {
    lastError: number;
}

export const COMDLG32_SCHEMA = {
    module: COMDLG32_FIELDS,
    state: stateKeys<Comdlg32State>({ lastError: true }),
};

class DialogGuest32 extends Guest32 implements DialogGuest {
    constructor(readonly dialogErrors: DialogGuest["dialogErrors"]) { super(); }
    get files(): VirtualFileSystem { return System.getInstance().fileSystem; }
    park(work: Promise<number>): number { return this.defer(work); }
}

export class Comdlg32 implements IModule {
    name = "comdlg32";
    exports: Record<string, ThunkImplementation> = {};

    /** One for all threads, as savestates have it. */
    private lastError: number = 0;

    captureSavestate(): Comdlg32State {
        return { lastError: this.lastError };
    }

    restoreSavestate(s: Comdlg32State): void {
        this.lastError = s.lastError;
    }

    registerSavestate(): () => void {
        return savestateParticipants.add({
            id: 'comdlg32', version: 1, order: 71, covers: ['comdlg32'], schema: COMDLG32_SCHEMA as unknown as SaveValue,
            capture: () => {
                try {
                    return this.captureSavestate() as unknown as SaveValue;
                } catch (e) {
                    throw e instanceof CaptureRefusal ? e : new CaptureRefusal(e instanceof Error ? e.message : String(e));
                }
            },
            restore: (saved) => this.restoreSavestate(saved as unknown as Comdlg32State),
        });
    }

    initialize(_process: Process): void {
        if (savestatesEnabled()) this.registerSavestate();
        const errors: DialogGuest["dialogErrors"] = { get: () => this.lastError, set: (_thread, error) => { this.lastError = error; } };
        Object.assign(this.exports, exports32(FILE_DIALOG_EXPORTS, new DialogGuest32(errors)));

        // Find/Replace text dialogs - return NULL (dialog not created)
        this.exports["FindTextA"] = this.stubDialogHandle("FindTextA");
        this.exports["FindTextW"] = this.stubDialogHandle("FindTextW");
        this.exports["ReplaceTextA"] = this.stubDialogHandle("ReplaceTextA");
        this.exports["ReplaceTextW"] = this.stubDialogHandle("ReplaceTextW");

        // Print dialog - return FALSE (user cancelled)
        this.exports["PrintDlgA"] = this.stubDialog("PrintDlgA");
        this.exports["PrintDlgW"] = this.stubDialog("PrintDlgW");
        this.exports["PrintDlgExA"] = this.stubDialog("PrintDlgExA");
        this.exports["PrintDlgExW"] = this.stubDialog("PrintDlgExW");

        // Color picker - return FALSE (user cancelled)
        this.exports["ChooseColorA"] = this.stubDialog("ChooseColorA");
        this.exports["ChooseColorW"] = this.stubDialog("ChooseColorW");

        // Font picker - return FALSE (user cancelled)
        this.exports["ChooseFontA"] = this.stubDialog("ChooseFontA");
        this.exports["ChooseFontW"] = this.stubDialog("ChooseFontW");
    }

    reset(): void {
        this.lastError = 0;
    }

    /**
     * Stub for dialog functions that return BOOL (TRUE/FALSE).
     * Returns FALSE (0) to indicate user cancelled the dialog.
     */
    private stubDialog(name: string): ThunkImplementation {
        return (ctx, mem, args) => {
            const lpStruct = args[0];
            Logger.verbose(LogCategory.SYSTEM, `${name}(0x${lpStruct.toString(16)}): stubbed (user cancelled)`);
            this.lastError = 0; // No error, just cancelled
            return 0; // FALSE - user cancelled
        };
    }

    /**
     * Stub for dialog functions that return HWND (window handle).
     * Returns NULL (0) to indicate dialog not created.
     */
    private stubDialogHandle(name: string): ThunkImplementation {
        return (ctx, mem, args) => {
            const lpStruct = args[0];
            Logger.verbose(LogCategory.SYSTEM, `${name}(0x${lpStruct.toString(16)}): stubbed (not implemented)`);
            this.lastError = 0; // No error
            return 0; // NULL - dialog not created
        };
    }
}
