/**
 * MSVCP140 — the C++ standard library of VS2015 and later: iostreams, locales and the functions
 * that throw for the containers. The classes are those of the real library to the byte, because
 * a program has half of their code in itself.
 *
 * The parts: msvcp140-layout (objects and vtables), -runtime (calls into the guest, the data
 * section), -exceptions, -locale, -streambuf, -numbers, -streams. The names and the sizes of
 * their arguments are in api/msvcp140-exports.
 */
import { MSVCP140_EXPORTS } from "../api/msvcp140-exports";
import type { IModule } from "../core/module";
import type { Process } from "../core/process";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { savestateParticipants, savestatesEnabled } from "../savestate/participant";
import { exceptionHandlers } from "./msvcp140-exceptions";
import { CHAR_KINDS } from "./msvcp140-layout";
import { Locales } from "./msvcp140-locale";
import { Numbers } from "./msvcp140-numbers";
import { FACET_IDS, Frame, Runtime, type Handlers } from "./msvcp140-runtime";
import { StreamBuffers } from "./msvcp140-streambuf";
import { Streams } from "./msvcp140-streams";
import type { Msvcrt } from "./msvcrt";

export class Msvcp140 implements IModule {
    name = "msvcp140";
    exports: Record<string, ThunkImplementation> = {};

    private msvcrt!: Msvcrt;
    private runtime!: Runtime;
    private streams!: Streams;

    setMsvcrt(msvcrt: Msvcrt): void { this.msvcrt = msvcrt; }

    initialize(process: Process): void {
        const runtime = this.runtime = new Runtime(this.name, process, this.msvcrt);
        const locales = new Locales(runtime), buffers = new StreamBuffers(runtime, locales), numbers = new Numbers(runtime, locales);
        this.streams = new Streams(runtime, locales, numbers, buffers);
        const handlers: Handlers = {
            ...exceptionHandlers(runtime), ...locales.handlers(), ...buffers.handlers(), ...numbers.handlers(), ...this.streams.handlers(),
        };
        for (const [key, handler] of Object.entries(handlers)) runtime.handlers.set(key, handler);
        for (const { name, handler, bytes, cdecl } of MSVCP140_EXPORTS) {
            runtime.handlers.set(name, handlers[handler]!);
            this.exports[name] = runtime.thunk(handler, handlers[handler]!, bytes, cdecl);
        }
        // The vtables lead to these. A program has no name for them.
        for (const { name, bytes, cdecl } of runtime.internalFunctions()) {
            this.exports[name] = runtime.thunk(name, handlers[name]!, bytes, cdecl);
        }
        this.publish(process);
        if (savestatesEnabled()) this.registerSavestate();
    }

    reregisterExports(process: Process): void { this.publish(process); }

    private publish(process: Process): void {
        const { runtime, streams } = this;
        runtime.publish(() => {
            // The classic locale needs no guest code, and none could run before the program.
            if (!streams.makeStandard(new Frame(runtime, 0)).next().done) throw new Error("msvcp140: guest code runs before the program");
        });
        for (const [name, address] of dataExports(runtime)) process.thunkGenerator.registerDataExport(this.name, name, address);
    }

    private registerSavestate(): () => void {
        return savestateParticipants.add({
            id: "msvcp140",
            version: 1,
            order: 6,
            covers: ["msvcp140"],
            schema: { state: ["base"] },
            capture: () => ({ base: this.runtime.statics.base }),
            verify: (state) => {
                const base = (state as { base?: number } | null)?.base;
                if (typeof base !== "number" || base !== (base >>> 0)) throw new Error("msvcp140: invalid address of the data section");
            },
            restore: (state) => this.runtime.adopt((state as { base: number }).base),
        });
    }
}

/** The variables of the DLL. */
function* dataExports({ statics }: Runtime): Generator<[name: string, address: number]> {
    const { vtables, vbtables } = statics;
    for (const { prefix, code: { char } } of CHAR_KINDS) {
        const traits = `U?$char_traits@${char}@std@@`, stream = (name: string): string => `?$basic_${name}@${char}${traits}@std@@`;
        for (const name of ["ios", "streambuf", "ostream", "istream", "iostream"]) yield [`??_7${stream(name)}6B@`, vtables[prefix + name]!];
        yield [`??_8${stream("ostream")}7B@`, vbtables.ostream];
        yield [`??_8${stream("istream")}7B@`, vbtables.istream];
        const half = (name: string): string => `??_8${stream("iostream")}7B?$basic_${name}@${char}${traits}@1@@`;
        yield [half("istream"), vbtables.iostreamIn];
        yield [half("ostream"), vbtables.iostreamOut];
        for (const facet of ["ctype", "codecvt", "num_get", "num_put"]) yield [`??_7${FACET_IDS[prefix + facet]}@std@@6B@`, vtables[prefix + facet]!];
    }
    for (const [facet, name] of Object.entries(FACET_IDS)) {
        yield [`?id@${name}@std@@2V0locale@2@A`, statics.ids[facet]!];
        if (facet.includes("moneypunct")) yield [`?intl@${name}@std@@2_NB`, facet.endsWith("Intl") ? statics.international : statics.notInternational];
    }
    for (const { name, reads, kind: { code: { char } }, object, pointer } of statics.streams) {
        const type = `?$basic_${reads ? "istream" : "ostream"}@${char}U?$char_traits@${char}@std@@@1@A`;
        yield [`?${name}@std@@3V${type}`, object];
        yield [`?_Ptr_${name}@std@@3PAV${type}`, pointer];
    }
    yield ["??_7_Facet_base@std@@6B@", vtables["facet_base"]!];
    yield ["??_7facet@locale@std@@6B@", vtables["facet"]!];
    yield ["??_7_Locimp@locale@std@@6B@", vtables["locimp"]!];
    yield ["??_7codecvt_base@std@@6B@", vtables["codecvt_base"]!];
    yield ["??_7ctype_base@std@@6B@", vtables["ctype_base"]!];
    yield ["??_7ios_base@std@@6B@", vtables["ios_base"]!];
    yield ["?_BADOFF@std@@3_JB", statics.badOffset];
    yield ["?_Clocptr@_Locimp@locale@std@@0PAV123@A", statics.classicImplementation];
    yield ["?_Id_cnt@id@locale@std@@0HA", statics.idCount];
    yield ["?_Index@ios_base@std@@0HA", statics.slotCount];
    yield ["?_Init_cnt@Init@ios_base@std@@0HA", statics.initCount];
    yield ["?_Init_cnt@_Winit@std@@0HA", statics.wideInitCount];
    yield ["?_Raise_handler@std@@3P6AXABVexception@stdext@@@ZA", statics.raiseHandler];
    yield ["?_Sync@ios_base@std@@0_NA", statics.syncWithStdio];
    yield ["?table_size@?$ctype@D@std@@2IB", statics.tableSize];
}