/**
 * _chkesp, which a program compiled with /GZ calls after each call of a function, with the comparison of
 * ESP in the flags and the function's result in EAX. A stub that goes to JS would lose both.
 */
import { writeGuestCode } from "../core/memory/guest-code";
import type { ThunkGenerator } from "../core/thunking/thunk-generator";

// jne +1; ret; int3; ret
const CODE = Uint8Array.of(0x75, 0x01, 0xc3, 0xcc, 0xc3);

export function writeChkesp(generator: ThunkGenerator, memory: Uint8Array): number {
    const address = generator.allocateRawCodeArea(CODE.length);
    writeGuestCode(memory, CODE, address);
    return address;
}