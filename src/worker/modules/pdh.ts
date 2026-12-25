/**
 * PDH.dll: performance counters of the guest machine. Queries, counters and their samples
 * live here; what the counters measure is in pdh-counters.ts.
 */

import type { IModule } from "../core/module";
import type { Process } from "../core/process";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Mem } from "../core/memory/mem-accessor";
import { savestateParticipants, savestatesEnabled, stateKeys, type FieldPolicy } from "../savestate/participant";
import type { SaveValue } from "../savestate/value-codec";
import { encodeAnsi, readAnsiFromGuest, readWideFromGuest } from "./codepage-utils";
import {
    PDH_CSTATUS_NO_MACHINE, PDH_CSTATUS_VALID_DATA, PERF_100NSEC_TIMER, PERF_100NSEC_TIMER_INV,
    calculate, isLocalMachine, parseCounterPath, perfIndexOfName, perfNameOfIndex, readCounter,
    type CounterPath, type Sample,
} from "./pdh-counters";

const ERROR_SUCCESS = 0;
const PDH_CSTATUS_NO_INSTANCE = 0x800007d1;
const PDH_MORE_DATA = 0x800007d2;
const PDH_NO_DATA = 0x800007d5;
const PDH_CSTATUS_INVALID_DATA = 0xc0000bba;
const PDH_INVALID_HANDLE = 0xc0000bbc;
const PDH_INVALID_ARGUMENT = 0xc0000bbd;
const PDH_INVALID_DATA = 0xc0000bc6;
const PDH_FILE_NOT_FOUND = 0xc0000bd1;
const PDH_STRING_NOT_FOUND = 0xc0000bd4;

const PDH_VERSION = 0x503;
const PDH_MAX_SCALE = 7;

const PDH_FMT_LONG = 0x100;
const PDH_FMT_DOUBLE = 0x200;
const PDH_FMT_LARGE = 0x400;
const PDH_FMT_NOSCALE = 0x1000;
const PDH_FMT_1000 = 0x2000;
const PDH_FMT_NODATA = 0x4000;
const PDH_FMT_NOCAP100 = 0x8000;
const VALUE_FORMATS = PDH_FMT_LONG | PDH_FMT_DOUBLE | PDH_FMT_LARGE;

const FILETIME_TICKS_PER_SECOND = 10_000_000n;
const TICKS_PER_MINUTE = 600_000_000;

interface Counter {
    query: number;
    path: string;
    /** Power of ten that the formatted value is multiplied by. */
    scale: number;
    /** What the last collection said about this counter. */
    status: number;
    last: Sample | null;
    previous: Sample | null;
}

export interface PdhState { nextHandle: number; queries: number[]; counters: [number, Counter][] }

export const PDH_FIELDS = {
    name: "transient", exports: "host", nextHandle: "save", queries: "save", counters: "save",
} as const satisfies Record<string, FieldPolicy>;

export const PDH_SCHEMA = {
    module: PDH_FIELDS,
    state: stateKeys<PdhState>({ nextHandle: true, queries: true, counters: true }),
    counter: stateKeys<Counter>({ query: true, path: true, scale: true, status: true, last: true, previous: true }),
};

/** PDH_FMT_COUNTERVALUE: +0 CStatus, +8 the 8-byte union. */
function formattedValue(status: number, format: number, value: number): Uint8Array {
    const out = new DataView(new ArrayBuffer(16));
    out.setUint32(0, status, true);
    if (format & PDH_FMT_DOUBLE) out.setFloat64(8, value, true);
    else if (format & PDH_FMT_LARGE) out.setBigInt64(8, BigInt(Math.trunc(value)), true);
    else out.setInt32(8, Math.max(-0x80000000, Math.min(0x7fffffff, Math.trunc(value))), true);
    return new Uint8Array(out.buffer);
}

/** PDH_RAW_COUNTER: +0 CStatus, +4 TimeStamp (local time), +16 FirstValue, +24 SecondValue, +32 MultiCount. */
function rawValue(status: number, sample: Sample | null): Uint8Array {
    const out = new DataView(new ArrayBuffer(40));
    out.setUint32(0, status, true);
    if (sample) {
        const localTime = sample.time - new Date().getTimezoneOffset() * TICKS_PER_MINUTE;
        out.setBigInt64(4, BigInt(Math.round(localTime)), true);
        out.setBigInt64(16, BigInt(Math.round(sample.reading[0])), true);
        out.setBigInt64(24, BigInt(Math.round(sample.reading[1])), true);
        out.setUint32(32, 1, true);
    }
    return new Uint8Array(out.buffer);
}

const writeBlock = (address: number, data: Uint8Array): number =>
    address !== 0 && Mem.writeBytes(address, data) === data.length ? ERROR_SUCCESS : PDH_INVALID_ARGUMENT;
const writeOut = (address: number, value: number): number =>
    address !== 0 && Mem.writeUint32(address, value) ? ERROR_SUCCESS : PDH_INVALID_ARGUMENT;

export class Pdh implements IModule {
    name = "pdh";
    exports: Record<string, ThunkImplementation> = {};
    private nextHandle = 0x10000;
    private queries = new Set<number>();
    private counters = new Map<number, Counter>();

    reset(): void {
        this.restoreSavestate({ nextHandle: 0x10000, queries: [], counters: [] });
    }

    captureSavestate(): PdhState {
        return { nextHandle: this.nextHandle, queries: [...this.queries], counters: [...this.counters] };
    }

    restoreSavestate(s: PdhState): void {
        this.nextHandle = s.nextHandle;
        this.queries = new Set(s.queries);
        this.counters = new Map(s.counters);
    }

    registerSavestate(): () => void {
        return savestateParticipants.add({
            id: 'pdh', version: 1, order: 80, covers: ["pdh"], schema: PDH_SCHEMA as unknown as SaveValue,
            capture: () => this.captureSavestate() as unknown as SaveValue,
            restore: (saved) => this.restoreSavestate(saved as unknown as PdhState),
        });
    }

    initialize(_process: Process): void {
        if (savestatesEnabled()) this.registerSavestate();

        for (const wide of [false, true]) {
            const suffix = wide ? "W" : "A";
            const read = wide ? readWideFromGuest : (mem: Uint8Array, ptr: number) => readAnsiFromGuest(mem, ptr);

            // PDH_STATUS PdhOpenQuery(LPCTSTR szDataSource, DWORD_PTR dwUserData, PDH_HQUERY *phQuery)
            this.exports[`PdhOpenQuery${suffix}`] = (_ctx, _mem, args) => {
                const dataSource = args[0]! >>> 0;
                const phQuery = args[2]! >>> 0;
                if (!phQuery) return PDH_INVALID_ARGUMENT;
                // A data source is a performance log; there are none, only live counters.
                if (dataSource) return PDH_FILE_NOT_FOUND;
                const status = writeOut(phQuery, this.nextHandle);
                if (status === ERROR_SUCCESS) this.queries.add(this.takeHandle());
                return status;
            };

            // PDH_STATUS PdhAddCounter(PDH_HQUERY, LPCTSTR szFullCounterPath, DWORD_PTR dwUserData, PDH_HCOUNTER *)
            this.exports[`PdhAddCounter${suffix}`] = (_ctx, mem, args) => {
                const [query = 0, pathPtr = 0, , phCounter = 0] = args.map((a) => a >>> 0);
                if (!phCounter || !pathPtr) return PDH_INVALID_ARGUMENT;
                if (!this.queries.has(query)) return PDH_INVALID_HANDLE;
                const path = read(mem, pathPtr);
                const problem = this.validatePath(path);
                const status = writeOut(phCounter, problem === ERROR_SUCCESS ? this.nextHandle : 0);
                if (problem !== ERROR_SUCCESS) return problem;
                if (status !== ERROR_SUCCESS) return status;
                this.counters.set(this.takeHandle(), {
                    query, path, scale: 0, status: PDH_CSTATUS_INVALID_DATA, last: null, previous: null,
                });
                return ERROR_SUCCESS;
            };

            // PDH_STATUS PdhValidatePath(LPCTSTR szFullPathBuffer)
            this.exports[`PdhValidatePath${suffix}`] = (_ctx, mem, args) => {
                const path = read(mem, args[0]! >>> 0);
                const problem = this.validatePath(path);
                if (problem !== ERROR_SUCCESS) return problem;
                return readCounter(parseCounterPath(path) as CounterPath) ? ERROR_SUCCESS : PDH_CSTATUS_NO_INSTANCE;
            };

            // PDH_STATUS PdhLookupPerfNameByIndex(LPCTSTR machine, DWORD dwNameIndex, LPTSTR buffer, LPDWORD pcchBuffer)
            this.exports[`PdhLookupPerfNameByIndex${suffix}`] = (_ctx, mem, args) => {
                const [machine = 0, index = 0, buffer = 0, pSize = 0] = args.map((a) => a >>> 0);
                if (machine && !isLocalMachine(read(mem, machine))) return PDH_CSTATUS_NO_MACHINE;
                const name = perfNameOfIndex(index);
                const size = pSize ? Mem.readUint32(pSize) : null;
                if (name === undefined || size === null) return PDH_INVALID_ARGUMENT;
                const text = wide
                    ? new Uint8Array(Uint16Array.from(`${name}\0`, (c) => c.charCodeAt(0)).buffer)
                    : encodeAnsi(`${name}\0`);
                Mem.writeUint32(pSize, name.length + 1);
                if (!buffer || size <= name.length) return PDH_MORE_DATA;
                return writeBlock(buffer, text);
            };

            // PDH_STATUS PdhLookupPerfIndexByName(LPCTSTR machine, LPCTSTR name, DWORD *pdwIndex)
            this.exports[`PdhLookupPerfIndexByName${suffix}`] = (_ctx, mem, args) => {
                const [machine = 0, name = 0, pIndex = 0] = args.map((a) => a >>> 0);
                if (!name || !pIndex) return PDH_INVALID_ARGUMENT;
                if (machine && !isLocalMachine(read(mem, machine))) return PDH_CSTATUS_NO_MACHINE;
                const index = perfIndexOfName(read(mem, name));
                return index === undefined ? PDH_STRING_NOT_FOUND : writeOut(pIndex, index);
            };
        }
        this.exports["PdhOpenQuery"] = this.exports["PdhOpenQueryW"]!;

        // PDH_STATUS PdhCloseQuery(PDH_HQUERY): closes its counters too.
        this.exports["PdhCloseQuery"] = (_ctx, _mem, args) => {
            const query = args[0]! >>> 0;
            if (!this.queries.delete(query)) return PDH_INVALID_HANDLE;
            for (const [handle, counter] of this.counters) {
                if (counter.query === query) this.counters.delete(handle);
            }
            return ERROR_SUCCESS;
        };

        // PDH_STATUS PdhRemoveCounter(PDH_HCOUNTER)
        this.exports["PdhRemoveCounter"] = (_ctx, _mem, args) =>
            this.counters.delete(args[0]! >>> 0) ? ERROR_SUCCESS : PDH_INVALID_HANDLE;

        // PDH_STATUS PdhCollectQueryData(PDH_HQUERY)
        this.exports["PdhCollectQueryData"] = (_ctx, _mem, args) => {
            const query = args[0]! >>> 0;
            if (!this.queries.has(query)) return PDH_INVALID_HANDLE;
            let collected = false;
            for (const counter of this.counters.values()) {
                if (counter.query !== query) continue;
                const sample = readCounter(parseCounterPath(counter.path) as CounterPath);
                counter.previous = sample && counter.last;
                counter.last = sample;
                counter.status = sample ? PDH_CSTATUS_VALID_DATA : PDH_CSTATUS_NO_INSTANCE;
                if (sample) collected = true;
            }
            return collected ? ERROR_SUCCESS : PDH_NO_DATA;
        };

        // PDH_STATUS PdhGetFormattedCounterValue(PDH_HCOUNTER, DWORD dwFormat, LPDWORD lpdwType, PPDH_FMT_COUNTERVALUE)
        this.exports["PdhGetFormattedCounterValue"] = (_ctx, _mem, args) => {
            const [handle = 0, format = 0, pType = 0, pValue = 0] = args.map((a) => a >>> 0);
            const valueFormat = format & VALUE_FORMATS;
            const single = valueFormat !== 0 && (valueFormat & (valueFormat - 1)) === 0;
            if (!pValue || !single || format & PDH_FMT_NODATA) return PDH_INVALID_ARGUMENT;
            const counter = this.counters.get(handle);
            if (!counter) return PDH_INVALID_HANDLE;
            const { type } = (parseCounterPath(counter.path) as CounterPath).counter;
            if (pType) Mem.writeUint32(pType, type);

            let value = counter.last && calculate(type, counter.last, counter.previous);
            if (value === null) {
                const status = counter.last ? PDH_CSTATUS_INVALID_DATA : counter.status;
                writeBlock(pValue, formattedValue(status, format, 0));
                return PDH_INVALID_DATA;
            }
            // A process may use more than one processor, which is above 100 % of one.
            const isLoad = type === PERF_100NSEC_TIMER || type === PERF_100NSEC_TIMER_INV;
            if (isLoad && !(format & PDH_FMT_NOCAP100)) value = Math.min(100, value);
            if (!(format & PDH_FMT_NOSCALE)) value *= 10 ** counter.scale;
            if (format & PDH_FMT_1000) value *= 1000;
            return writeBlock(pValue, formattedValue(PDH_CSTATUS_VALID_DATA, format, value));
        };

        // PDH_STATUS PdhGetRawCounterValue(PDH_HCOUNTER, LPDWORD lpdwType, PPDH_RAW_COUNTER)
        this.exports["PdhGetRawCounterValue"] = (_ctx, _mem, args) => {
            const [handle = 0, pType = 0, pValue = 0] = args.map((a) => a >>> 0);
            if (!pValue) return PDH_INVALID_ARGUMENT;
            const counter = this.counters.get(handle);
            if (!counter) return PDH_INVALID_HANDLE;
            if (pType) Mem.writeUint32(pType, (parseCounterPath(counter.path) as CounterPath).counter.type);
            return writeBlock(pValue, rawValue(counter.status, counter.last));
        };

        // PDH_STATUS PdhSetCounterScaleFactor(PDH_HCOUNTER, LONG lFactor)
        this.exports["PdhSetCounterScaleFactor"] = (_ctx, _mem, args) => {
            const counter = this.counters.get(args[0]! >>> 0);
            const factor = args[1]! | 0;
            if (!counter) return PDH_INVALID_HANDLE;
            if (Math.abs(factor) > PDH_MAX_SCALE) return PDH_INVALID_ARGUMENT;
            counter.scale = factor;
            return ERROR_SUCCESS;
        };

        // PDH_STATUS PdhGetCounterTimeBase(PDH_HCOUNTER, LONGLONG *pTimeBase)
        this.exports["PdhGetCounterTimeBase"] = (_ctx, _mem, args) => {
            if (!(args[1]! >>> 0)) return PDH_INVALID_ARGUMENT;
            if (!this.counters.has(args[0]! >>> 0)) return PDH_INVALID_HANDLE;
            return writeBlock(args[1]! >>> 0, new Uint8Array(BigInt64Array.of(FILETIME_TICKS_PER_SECOND).buffer));
        };

        // PDH_STATUS PdhGetDllVersion(LPDWORD lpdwVersion)
        this.exports["PdhGetDllVersion"] = (_ctx, _mem, args) => writeOut(args[0]! >>> 0, PDH_VERSION);
    }

    private takeHandle(): number {
        const handle = this.nextHandle;
        this.nextHandle += 4;
        return handle;
    }

    private validatePath(path: string): number {
        if (!path) return PDH_INVALID_ARGUMENT;
        const parsed = parseCounterPath(path);
        return typeof parsed === "number" ? parsed : ERROR_SUCCESS;
    }
}