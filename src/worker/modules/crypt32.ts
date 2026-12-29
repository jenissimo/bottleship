import type { IModule } from "../core/module";
import type { Process } from "../core/process";
import { CERTIFICATE_EXPORTS } from "../winapi/crypt32/certificate-exports";
import { cryptGuest32 } from "../winapi/crypt32/crypt-guest32";
import { PROTECTION_EXPORTS } from "../winapi/crypt32/protect";
import { exports32 } from "../winapi/guest32";

export class Crypt32 implements IModule {
    name = "crypt32";
    exports = exports32({ ...CERTIFICATE_EXPORTS, ...PROTECTION_EXPORTS }, cryptGuest32);

    initialize(_process: Process): void {}
    reset(): void { cryptGuest32.forget(); }
}
