import { System } from "../../core/system";
import { moduleResources } from "../../modules/kernel32/icon-extractor";
import type { FindResource } from "./icon-image";
import type { IconGuest } from "./icons";
import { UserGuest32 } from "./user-guest32";

class IconGuest32 extends UserGuest32 implements IconGuest {
    readonly sharedImages: IconGuest["sharedImages"] = new Map();
    get files() { return System.getInstance().fileSystem; }
    get images() { return System.getInstance().resourceProvider; }

    resourcesOf(module: number): FindResource {
        return moduleResources(System.getInstance().process!.getCurrentMemory(), module);
    }

    park(work: Promise<number>): number { return this.defer(work); }
}

// @transient(the call being answered, and pictures that are found again among the resources of their module)
export const iconGuest32 = new IconGuest32();
