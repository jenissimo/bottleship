import { expect, test } from 'bun:test';
import { ThunkDispatcher } from '../../src/worker/core/thunking/thunk-dispatcher';
import { ThunkGenerator } from '../../src/worker/core/thunking/thunk-generator';

// The CRT exports pairs of different functions whose names differ only in a leading underscore:
// exit runs the atexit handlers and _exit does not, _Strftime takes one argument more than strftime.

type Handler = () => number;
const strftime: Handler = () => 4, strftimeWithLocale: Handler = () => 5;

function fixture(...imports: string[]) {
    const gen = new ThunkGenerator();
    gen.setBaseAddress(0x21046000);
    const load = (...names: string[]) =>
        gen.generateStubDll('msvcrt', names.map(name => ({ name, argCount: 4, callingConvention: 'cdecl' })));
    load(...imports);
    const d: any = new ThunkDispatcher({ add_listener() {} } as any, gen);
    const handlerOf = (name: string): Handler | undefined => {
        const stub = gen.getAllStubs().find(s => s.functionName === name)!;
        return d.dispatchTable[stub.functionId] ?? undefined;
    };
    return { d: d as ThunkDispatcher, load, handlerOf };
}

for (const order of [['_Strftime', 'strftime'], ['strftime', '_Strftime']]) {
    test(`an imported strftime keeps its own handler (${order.join(' first, then ')})`, () => {
        const { d, load, handlerOf } = fixture('strftime');
        for (const name of order) d.register('msvcrt', name, (name === 'strftime' ? strftime : strftimeWithLocale) as never);
        expect(handlerOf('strftime')).toBe(strftime);

        // Every module that loads later applies what is still waiting for a stub.
        d.applyPendingRegistrations();
        expect(handlerOf('strftime')).toBe(strftime);
        load('_Strftime');
        d.applyPendingRegistrations();
        expect(handlerOf('_Strftime')).toBe(strftimeWithLocale);
        expect(handlerOf('strftime')).toBe(strftime);
    });
}

test('both handlers waiting for a stub reach only their own', () => {
    const { d, load, handlerOf } = fixture('memcpy');
    d.register('msvcrt', 'strftime', strftime as never);
    d.register('msvcrt', '_Strftime', strftimeWithLocale as never);
    load('strftime');
    d.applyPendingRegistrations();
    expect(handlerOf('strftime')).toBe(strftime);
});

test('another spelling still serves a name that has no handler of its own', () => {
    const { d, load, handlerOf } = fixture('stricmp');
    d.register('msvcrt', '_stricmp', strftime as never);
    expect(handlerOf('stricmp')).toBe(strftime);
    d.register('msvcrt', '_strdup', strftime as never);
    load('strdup');
    d.applyPendingRegistrations();
    expect(handlerOf('strdup')).toBe(strftime);
});
