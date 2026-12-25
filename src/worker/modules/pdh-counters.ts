/**
 * The performance counters of the guest machine: the objects, counters and instances that
 * PDH paths name, read from what the emulator really knows. A counter without a source is
 * left out, so a path to it fails the way an unknown counter does.
 */

import { guestProcessorCount } from "../core/guest-cpu-identity";
import { GUEST_COMPUTER_NAME } from "../core/guest-identity";
import { guestMemoryStatus } from "../core/guest-memory-status";
import { System } from "../core/system";
import { TimeService } from "../runtime/time";
import { listProcesses, listThreads } from "./kernel32/process/process-list";
import { VIRTUAL_CURRENT_PROCESS_ID } from "./kernel32/process/virtual-process-manager";

// winperf.h counter types.
export const PERF_COUNTER_RAWCOUNT = 0x00010000;
export const PERF_COUNTER_LARGE_RAWCOUNT = 0x00010100;
export const PERF_RAW_FRACTION = 0x20020400;
export const PERF_100NSEC_TIMER = 0x20510500;
export const PERF_100NSEC_TIMER_INV = 0x21510500;
export const PERF_ELAPSED_TIME = 0x30240500;

export const PDH_CSTATUS_VALID_DATA = 0;
export const PDH_CSTATUS_NO_MACHINE = 0x800007d0;
export const PDH_CSTATUS_NO_OBJECT = 0xc0000bb8;
export const PDH_CSTATUS_NO_COUNTER = 0xc0000bb9;
export const PDH_CSTATUS_BAD_COUNTERNAME = 0xc0000bc0;

const TICKS_PER_MS = 10_000;
const TICKS_PER_SECOND = 10_000_000;
const UNIX_EPOCH_TICKS = 11_644_473_600 * TICKS_PER_SECOND;

/** FirstValue and SecondValue of PDH_RAW_COUNTER. Ticks of a FILETIME lose about 2 µs in a double. */
export type Reading = readonly [first: number, second: number];

export interface Sample { time: number; reading: Reading }

interface Instance { name: string }

interface ProcessInstance extends Instance { pid: number; threads: number; measured: boolean }

interface CounterDefinition<I extends Instance = Instance> {
    /** Index in the registry's name table, for PdhLookupPerfNameByIndex. */
    index: number;
    name: string;
    type: number;
    /** Null when this instance has no data. */
    read(instance: I, now: number): Reading | null;
}

interface PerfObject {
    index: number;
    name: string;
    /** Absent for an object with a single, unnamed instance. */
    instances?: () => Instance[];
    counters: CounterDefinition[];
}

/** The system time as FILETIME ticks (UTC). */
export function systemTimeTicks(): number {
    return TimeService.getInstance().nowUnixMs() * TICKS_PER_MS + UNIX_EPOCH_TICKS;
}

function busyTicks(): number {
    const perThread = Object.values(System.getInstance().scheduler.getThreadCpuMs());
    return perThread.reduce((sum, ms) => sum + ms, 0) * TICKS_PER_MS;
}

/** The scheduler knows the load of the machine, not of one processor, so it is spread evenly. */
const busyTicksPerProcessor = () => busyTicks() / guestProcessorCount();

const raw = (value: number): Reading => [value, 0];

function processorInstances(): Instance[] {
    const names = Array.from({ length: guestProcessorCount() }, (_, i) => ({ name: String(i) }));
    return [...names, { name: "_Total" }];
}

function processInstances(): ProcessInstance[] {
    const threads = listThreads();
    const instances = listProcesses().map(({ pid, exeName }) => ({
        name: exeName.replace(/\.exe$/i, ""),
        pid,
        threads: threads.filter((t) => t.ownerPid === pid).length,
        // Another process of the guest runs in its own worker; its load and memory are not known here.
        measured: pid === VIRTUAL_CURRENT_PROCESS_ID,
    }));
    return [...instances, { name: "_Total", pid: 0, threads: threads.length, measured: true }];
}

const committedBytes = () => guestMemoryStatus().total - guestMemoryStatus().available;
const processBytes = (instance: ProcessInstance) =>
    instance.measured ? raw(System.getInstance().process?.memory.getMetrics().currentBytes ?? 0) : null;
const processBusy = (instance: ProcessInstance, now: number): Reading | null => instance.measured ? [busyTicks(), now] : null;

const PROCESS_COUNTERS: CounterDefinition<ProcessInstance>[] = [
    { index: 6, name: "% Processor Time", type: PERF_100NSEC_TIMER, read: processBusy },
    { index: 142, name: "% User Time", type: PERF_100NSEC_TIMER, read: processBusy },
    { index: 144, name: "% Privileged Time", type: PERF_100NSEC_TIMER, read: (i, now) => i.measured ? [0, now] : null },
    { index: 180, name: "Working Set", type: PERF_COUNTER_LARGE_RAWCOUNT, read: processBytes },
    { index: 186, name: "Private Bytes", type: PERF_COUNTER_LARGE_RAWCOUNT, read: processBytes },
    { index: 680, name: "Thread Count", type: PERF_COUNTER_RAWCOUNT, read: (i) => raw(i.threads) },
    { index: 784, name: "ID Process", type: PERF_COUNTER_RAWCOUNT, read: (i) => raw(i.pid) },
];

const OBJECTS: PerfObject[] = [
    {
        index: 2, name: "System", counters: [
            { index: 44, name: "Processor Queue Length", type: PERF_COUNTER_RAWCOUNT, read: () => raw(System.getInstance().scheduler.getThreadSummary().ready) },
            { index: 248, name: "Processes", type: PERF_COUNTER_RAWCOUNT, read: () => raw(listProcesses().length) },
            { index: 250, name: "Threads", type: PERF_COUNTER_RAWCOUNT, read: () => raw(listThreads().length) },
            { index: 674, name: "System Up Time", type: PERF_ELAPSED_TIME, read: (_, now) => [now - TimeService.getInstance().guestTickMs() * TICKS_PER_MS, now] },
        ],
    },
    {
        index: 4, name: "Memory", counters: [
            { index: 24, name: "Available Bytes", type: PERF_COUNTER_LARGE_RAWCOUNT, read: () => raw(guestMemoryStatus().available) },
            { index: 26, name: "Committed Bytes", type: PERF_COUNTER_LARGE_RAWCOUNT, read: () => raw(committedBytes()) },
            { index: 30, name: "Commit Limit", type: PERF_COUNTER_LARGE_RAWCOUNT, read: () => raw(guestMemoryStatus().total) },
            { index: 1380, name: "Available KBytes", type: PERF_COUNTER_LARGE_RAWCOUNT, read: () => raw(Math.floor(guestMemoryStatus().available / 1024)) },
            { index: 1382, name: "Available MBytes", type: PERF_COUNTER_LARGE_RAWCOUNT, read: () => raw(Math.floor(guestMemoryStatus().available / 1048576)) },
            { index: 1406, name: "% Committed Bytes In Use", type: PERF_RAW_FRACTION, read: () => [committedBytes(), guestMemoryStatus().total] },
        ],
    },
    {
        index: 238, name: "Processor", instances: processorInstances, counters: [
            // Windows counts the idle time and inverts it.
            { index: 6, name: "% Processor Time", type: PERF_100NSEC_TIMER_INV, read: (_, now) => [now - busyTicksPerProcessor(), now] },
            { index: 142, name: "% User Time", type: PERF_100NSEC_TIMER, read: (_, now) => [busyTicksPerProcessor(), now] },
            { index: 144, name: "% Privileged Time", type: PERF_100NSEC_TIMER, read: (_, now) => [0, now] },
            { index: 1746, name: "% Idle Time", type: PERF_100NSEC_TIMER, read: (_, now) => [now - busyTicksPerProcessor(), now] },
        ],
    },
    { index: 230, name: "Process", instances: processInstances, counters: PROCESS_COUNTERS as CounterDefinition[] },
];

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function isLocalMachine(name: string): boolean {
    return sameName(name.replace(/^\\\\/, ""), GUEST_COMPUTER_NAME);
}

export interface CounterPath { counter: CounterDefinition; instances: (() => Instance[]) | undefined; instance: string }

/** Resolves `\\machine\object(instance#n)\counter`, or answers with the status that says why not. */
export function parseCounterPath(path: string): CounterPath | number {
    const machine = /^\\\\([^\\]+)(.*)$/.exec(path);
    if (machine && !isLocalMachine(machine[1]!)) return PDH_CSTATUS_NO_MACHINE;
    const parts = /^\\([^\\]+?)(?:\(([^\\]*)\))?\\([^\\]*)$/.exec(machine ? machine[2]! : path);
    if (!parts) return PDH_CSTATUS_BAD_COUNTERNAME;
    const [, objectName = "", instance = "", counterName = ""] = parts;
    const object = OBJECTS.find((o) => sameName(o.name, objectName));
    if (!object) return PDH_CSTATUS_NO_OBJECT;
    const counter = object.counters.find((c) => sameName(c.name, counterName));
    if (!counter) return PDH_CSTATUS_NO_COUNTER;
    if (object.instances && !instance) return PDH_CSTATUS_BAD_COUNTERNAME;
    return { counter, instances: object.instances, instance };
}

/** Null when the instance does not exist now: it may appear later, so this is no error of the path. */
export function readCounter({ counter, instances, instance }: CounterPath): Sample | null {
    const time = systemTimeTicks();
    let selected: Instance | undefined = { name: "" };
    if (instances) {
        const [, name = "", occurrence = "0"] = /^(.*?)(?:#(\d+))?$/.exec(instance) ?? [];
        const matching = instances().filter((i) => name === "*" || sameName(i.name, name));
        selected = matching[Number(occurrence)];
    }
    const reading = selected ? counter.read(selected, time) : null;
    return reading && { time, reading };
}

/** The displayed value of a counter, or null while a rate still needs a second sample. */
export function calculate(type: number, last: Sample, previous: Sample | null): number | null {
    const [first, second] = last.reading;
    switch (type) {
        case PERF_RAW_FRACTION: return second === 0 ? 0 : 100 * first / second;
        case PERF_ELAPSED_TIME: return (second - first) / TICKS_PER_SECOND;
        case PERF_100NSEC_TIMER:
        case PERF_100NSEC_TIMER_INV: {
            if (!previous) return null;
            const elapsed = second - previous.reading[1];
            const share = elapsed > 0 ? 100 * (first - previous.reading[0]) / elapsed : 0;
            return Math.max(0, type === PERF_100NSEC_TIMER_INV && elapsed > 0 ? 100 - share : share);
        }
        default: return first;
    }
}

export function perfNameOfIndex(index: number): string | undefined {
    return OBJECTS.flatMap((o) => [o, ...o.counters]).find((e) => e.index === index)?.name;
}

export function perfIndexOfName(name: string): number | undefined {
    return OBJECTS.flatMap((o) => [o, ...o.counters]).find((e) => sameName(e.name, name))?.index;
}