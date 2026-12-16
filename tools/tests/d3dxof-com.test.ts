import { expect, test } from 'bun:test';
import { D3dxof } from '../../src/worker/modules/d3dxof';

test('COM file enumerates template-driven memory objects, references and stable data', async () => {
    const memory=new Uint8Array(65536), view=new DataView(memory.buffer);
    let next=0x2000, object=0x100;
    const process={getCurrentMemory:()=>memory,addressSpace:{validateRange:(p:number,n:number)=>p>0&&p+n<=memory.length},
        memory:{alloc:(n:number)=>{const p=next;next+=(n+3)&~3;return p;},free:()=>{}}};
    const x:any=new D3dxof(); x.initialize(process as any);
    x.install=()=>true;
    x.make=(s:any)=>{const p=object;object+=4;x.objects.set(p,s);return p;};
    x.free=(p:number)=>x.objects.delete(p);
    expect(x.exports.DirectXFileCreate({},memory,[0x40])).toBe(0);
    const file=view.getUint32(0x40,true);
    const word=(v:number)=>[v&255,v>>8&255], dword=(v:number)=>[v&255,v>>8&255,v>>16&255,v>>24&255];
    const name=(s:string)=>[...word(1),...dword(s.length),...new TextEncoder().encode(s)];
    const raw=Uint8Array.from([...new TextEncoder().encode('xof 0302bin 0032'),...word(31),...name('Thing'),...word(10),...word(5),...new Uint8Array(16),...word(41),...name('value'),...word(20),...word(11)]);
    memory.set(raw,0x500);
    expect(x.call('file','RegisterTemplates',[file,0x500,raw.length])).toBe(0);
    const text=new TextEncoder().encode('xof 0302txt 0032\nThing target { 42; } Thing other { 5; { target } }');
    memory.set(text,0x800);view.setUint32(0x80,0x800,true);view.setUint32(0x84,text.length,true);
    expect(await x.call('file','CreateEnumObject',[file,0x80,2,0x44])).toBe(0);
    const en=view.getUint32(0x44,true);
    expect(x.call('enum','GetNextDataObject',[en,0x48])).toBe(0);
    const first=view.getUint32(0x48,true);
    expect(x.call('data','GetName',[first,0,0x50])).toBe(0);expect(view.getUint32(0x50,true)).toBe(7);
    expect(x.call('data','GetData',[first,0,0x54,0x58])).toBe(0);
    const data=view.getUint32(0x58,true);expect(view.getUint32(data,true)).toBe(42);
    expect(x.call('data','GetData',[first,0,0x54,0x58])).toBe(0);expect(view.getUint32(0x58,true)).toBe(data);
    expect(x.call('enum','GetNextDataObject',[en,0x48])).toBe(0);
    const second=view.getUint32(0x48,true);
    expect(x.call('data','GetNextObject',[second,0x48])).toBe(0);
    const ref=view.getUint32(0x48,true);
    expect(x.call('reference','Resolve',[ref,0x48])).toBe(0);
    const resolved=view.getUint32(0x48,true);
    expect(x.call('data','GetData',[resolved,0,0x54,0x58])).toBe(0);
    expect(view.getUint32(view.getUint32(0x58,true),true)).toBe(42);
    const {encodeValue,decodeValue}=await import('../../src/worker/savestate/value-codec');
    const saved=decodeValue(encodeValue(x.captureState()));
    x.restoreState(saved);
    expect(x.call('data','GetData',[resolved,0,0x54,0x58])).toBe(0);
    expect(view.getUint32(view.getUint32(0x58,true),true)).toBe(42);
    expect(x.call('enum','GetNextDataObject',[en,0x48])).toBe(0x88760367);expect(view.getUint32(0x48,true)).toBe(0);
    expect(x.call('data','Release',[first])).toBe(0);
});

test('creates actual guest COM vtables with callable registered methods', async () => {
    const { Mem } = await import('../../src/worker/core/memory/mem-accessor');
    const { ThunkGenerator } = await import('../../src/worker/core/thunking/thunk-generator');
    const memory=new Uint8Array(0x200000), view=new DataView(memory.buffer), handlers=new Map<string,any>();
    let next=0x100000;
    const alloc=(n:number)=>{const p=next;next+=(n+15)&~15;return p;};
    const tg=new ThunkGenerator();tg.setBaseAddress(0x1000);
    Mem.bind(()=>memory,(p,n)=>p>=0&&p+n<=memory.length);
    const process={getCurrentMemory:()=>memory, thunkGenerator:tg,
        addressSpace:{validateRange:(p:number,n:number)=>p>0&&p+n<=memory.length},
        memory:{alloc,allocAt:()=>{},allocSystemBlock:alloc,freeSystemBlock:()=>{},free:()=>{}},
        dispatcher:{registerModule:(name:string,functions:any)=>{for(const [k,v] of Object.entries(functions))handlers.set(`${name}:${k}`,v)},applyPendingRegistrations:()=>{}}};
    const x=new D3dxof();x.initialize(process as any);
    expect(x.exports.DirectXFileCreate({} as any,memory,[0x40])).toBe(0);
    const obj=view.getUint32(0x40,true),table=view.getUint32(obj,true);
    expect(obj).toBeGreaterThan(0);expect(table).toBeGreaterThan(0);
    for(let i=0;i<6;i++)expect(view.getUint32(table+i*4,true)).toBeGreaterThan(0);
    expect(handlers.get('d3dxof_file:file_AddRef')({},memory,[obj])).toBe(2);
    const { encodeValue, decodeValue } = await import('../../src/worker/savestate/value-codec');
    const encoded=encodeValue(x.captureState() as any);
    x.restoreState(decodeValue(encoded) as any);
    expect(handlers.get('d3dxof_file:file_Release')({},memory,[obj])).toBe(1);
    expect(handlers.get('d3dxof_file:file_Release')({},memory,[obj])).toBe(0);
});

test('DirectXFileCreate is registered as a one-argument stdcall import', async () => {
    const {APIRegistry}=await import('../../src/worker/core/api-registry');
    const registry=APIRegistry.getInstance();
    expect(registry.getArgCount('d3dxof','DirectXFileCreate')).toBe(1);
    expect(registry.getStackCleanupBytes('d3dxof','DirectXFileCreate')).toBe(4);
});

test('copies shared guest path bytes and maps failed asynchronous reads to an HRESULT', async () => {
    const {System}=await import('../../src/worker/core/system');
    const system=System.getInstance(), originalFs=system.fileSystem, OriginalDecoder=globalThis.TextDecoder;
    const memory=new Uint8Array(new SharedArrayBuffer(4096));
    const path=new TextEncoder().encode('model.x\0');memory.set(path,0x100);
    class BrowserDecoder extends OriginalDecoder {
        decode(input?: AllowSharedBufferSource, options?: TextDecodeOptions):string {
            if(input && ArrayBuffer.isView(input) && input.buffer instanceof SharedArrayBuffer) throw new TypeError('shared bytes rejected');
            return super.decode(input,options);
        }
    }
    try {
        globalThis.TextDecoder=BrowserDecoder;
        let requested='';
        system.fileSystem={openSync:(p:string)=>{requested=p;return {path:p}},getFileSize:()=>10,read:async()=>{throw new Error('I/O failed')}} as any;
        const x:any=new D3dxof(); x.initialize({getCurrentMemory:()=>memory,addressSpace:{validateRange:(p:number,n:number)=>p>0&&p+n<=memory.length}} as any);
        x.objects.set(0x20,{kind:'file',refs:1,cursor:0,blocks:[],templates:new Map()});
        expect(await x.call('file','CreateEnumObject',[0x20,0x100,0,0x40])).toBe(0x88760362);
        expect(requested).toBe('model.x');
        expect(new DataView(memory.buffer).getUint32(0x40,true)).toBe(0);
    } finally {system.fileSystem=originalFs;globalThis.TextDecoder=OriginalDecoder;}
});

function lookupFixture() {
    const memory=new Uint8Array(65536), view=new DataView(memory.buffer);
    let next=0x4000, object=0x100;
    const process={getCurrentMemory:()=>memory,addressSpace:{validateRange:(p:number,n:number)=>p>0&&p+n<=memory.length},
        memory:{alloc:(n:number)=>{const p=next;next+=(n+3)&~3;return p;},free:()=>{}}};
    const x:any=new D3dxof(); x.initialize(process as any);
    x.install=()=>true;
    x.make=(s:any)=>{const p=object;object+=4;x.objects.set(p,s);return p;};
    x.free=(p:number)=>x.objects.delete(p);
    x.exports.DirectXFileCreate({},memory,[0x40]);
    const file=view.getUint32(0x40,true);
    const word=(v:number)=>[v&255,v>>8&255], dword=(v:number)=>[v&255,v>>8&255,v>>16&255,v>>24&255];
    const name=(s:string)=>[...word(1),...dword(s.length),...new TextEncoder().encode(s)];
    const raw=Uint8Array.from([...new TextEncoder().encode('xof 0302bin 0032'),...word(31),...name('Thing'),...word(10),...word(5),...new Uint8Array(16),
        ...word(41),...name('value'),...word(20),...word(49),...name('path'),...word(20),...word(11)]);
    memory.set(raw,0x500);
    expect(x.call('file','RegisterTemplates',[file,0x500,raw.length])).toBe(0);
    const head=new TextEncoder().encode('xof 0302txt 0032\nThing target { <11111111-2222-3333-4444-555555555555> 42; "caf');
    const tail=new TextEncoder().encode('"; } Thing other { <aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee> 7; "x"; }');
    const text=Uint8Array.from([...head,0xe9,...tail]);
    memory.set(text,0x800);view.setUint32(0x80,0x800,true);view.setUint32(0x84,text.length,true);
    return {x,memory,view,file,text};
}

test('enumerator lookups by name and id return the object without advancing enumeration', async () => {
    const {x,memory,view,file}=lookupFixture();
    expect(await x.call('file','CreateEnumObject',[file,0x80,2,0x44])).toBe(0);
    const en=view.getUint32(0x44,true);
    memory.set(new TextEncoder().encode('other\0'),0x900);
    expect(x.call('enum','GetDataObjectByName',[en,0x900,0x48])).toBe(0);
    const byName=view.getUint32(0x48,true);
    expect(x.call('data','GetData',[byName,0,0x54,0x58])).toBe(0);
    expect(view.getUint32(view.getUint32(0x58,true),true)).toBe(7);
    memory.set([0x11,0x11,0x11,0x11,0x22,0x22,0x33,0x33,0x44,0x44,0x55,0x55,0x55,0x55,0x55,0x55],0x940);
    expect(x.call('enum','GetDataObjectById',[en,0x940,0x4c])).toBe(0);
    const byId=view.getUint32(0x4c,true);
    expect(x.call('data','GetData',[byId,0,0x54,0x58])).toBe(0);
    expect(view.getUint32(view.getUint32(0x58,true),true)).toBe(42);
    expect(x.call('data','GetId',[byId,0x960])).toBe(0);
    expect(Array.from(memory.slice(0x960,0x970))).toEqual(Array.from(memory.slice(0x940,0x950)));
    expect(x.call('enum','GetNextDataObject',[en,0x50])).toBe(0);
    expect(x.call('data','GetData',[view.getUint32(0x50,true),0,0x54,0x58])).toBe(0);
    expect(view.getUint32(view.getUint32(0x58,true),true)).toBe(42);
});

test('enumerator lookups report missing names and ids and clear the output', async () => {
    const {x,memory,view,file}=lookupFixture();
    expect(await x.call('file','CreateEnumObject',[file,0x80,2,0x44])).toBe(0);
    const en=view.getUint32(0x44,true);
    memory.set(new TextEncoder().encode('missing\0'),0x900);
    view.setUint32(0x48,0xdead,true);
    expect(x.call('enum','GetDataObjectByName',[en,0x900,0x48])).toBe(0x88760357);
    expect(view.getUint32(0x48,true)).toBe(0);
    memory.fill(0x77,0x940,0x950);
    view.setUint32(0x4c,0xdead,true);
    expect(x.call('enum','GetDataObjectById',[en,0x940,0x4c])).toBe(0x88760357);
    expect(view.getUint32(0x4c,true)).toBe(0);
    expect(x.call('enum','GetDataObjectByName',[en,0,0x48])).toBe(0x88760353);
    expect(x.call('enum','GetNextDataObject',[en,0x50])).toBe(0);
});

test('GetData returns LPSTR members as the original ANSI bytes with a NUL terminator', async () => {
    const {x,memory,view,file}=lookupFixture();
    expect(await x.call('file','CreateEnumObject',[file,0x80,2,0x44])).toBe(0);
    const en=view.getUint32(0x44,true);
    expect(x.call('enum','GetNextDataObject',[en,0x48])).toBe(0);
    const first=view.getUint32(0x48,true);
    expect(x.call('data','GetData',[first,0,0x54,0x58])).toBe(0);
    const data=view.getUint32(0x58,true), pointer=view.getUint32(data+4,true);
    expect(Array.from(memory.slice(pointer,pointer+6))).toEqual([0x63,0x61,0x66,0xe9,0,0]);
});

async function realVtableFixture() {
    const { Mem } = await import('../../src/worker/core/memory/mem-accessor');
    const { ThunkGenerator } = await import('../../src/worker/core/thunking/thunk-generator');
    const memory=new Uint8Array(0x200000), view=new DataView(memory.buffer), handlers=new Map<string,any>();
    let next=0x100000;
    const alloc=(n:number)=>{const p=next;next+=(n+15)&~15;return p;};
    const tg=new ThunkGenerator();tg.setBaseAddress(0x1000);
    Mem.bind(()=>memory,(p,n)=>p>=0&&p+n<=memory.length);
    const process={getCurrentMemory:()=>memory, thunkGenerator:tg,
        addressSpace:{validateRange:(p:number,n:number)=>p>0&&p+n<=memory.length},
        memory:{alloc,allocAt:()=>{},allocSystemBlock:alloc,freeSystemBlock:()=>{},free:()=>{}},
        dispatcher:{registerModule:(name:string,functions:any)=>{for(const [k,v] of Object.entries(functions))handlers.set(`${name}:${k}`,v)},applyPendingRegistrations:()=>{}}};
    const x=new D3dxof();x.initialize(process as any);
    const resetGuest=()=>{x.reset();tg.reset();tg.setBaseAddress(0x1000);handlers.clear();};
    return {x,memory,view,handlers,resetGuest};
}

test('a second game load installs fresh vtables after reset and stale objects are gone', async () => {
    const {x,memory,view,handlers,resetGuest}=await realVtableFixture();
    expect(x.exports.DirectXFileCreate({} as any,memory,[0x40])).toBe(0);
    const first=view.getUint32(0x40,true), firstTable=view.getUint32(first,true);
    expect(handlers.get('d3dxof_file:file_AddRef')({},memory,[first])).toBe(2);
    resetGuest();
    expect(handlers.size).toBe(0);
    expect(x.exports.DirectXFileCreate({} as any,memory,[0x44])).toBe(0);
    expect(handlers.size).toBeGreaterThan(0);
    const second=view.getUint32(0x44,true), secondTable=view.getUint32(second,true);
    expect(secondTable).not.toBe(firstTable);
    for(let i=0;i<6;i++)expect(view.getUint32(secondTable+i*4,true)).toBeGreaterThan(0);
    expect(handlers.get('d3dxof_file:file_AddRef')({},memory,[second])).toBe(2);
    expect(handlers.get('d3dxof_file:file_AddRef')({},memory,[first])).toBe(0x88760353);
});

test('a file read finishing after a reset leaves the next game output untouched', async () => {
    const {System}=await import('../../src/worker/core/system');
    const system=System.getInstance(), originalFs=system.fileSystem;
    try {
        const {x,memory,view,handlers,resetGuest}=await realVtableFixture();
        memory.set(new TextEncoder().encode('model.x\0'),0x100);
        let finish:(bytes:Uint8Array)=>void=()=>undefined;
        system.fileSystem={openSync:(p:string)=>({path:p}),getFileSize:()=>10,read:()=>new Promise<Uint8Array>(resolve=>{finish=resolve;})} as any;
        expect(x.exports.DirectXFileCreate({} as any,memory,[0x40])).toBe(0);
        const oldFile=view.getUint32(0x40,true);
        view.setUint32(0x60,0,true);
        const pending=handlers.get('d3dxof_file:file_CreateEnumObject')({},memory,[oldFile,0x100,0,0x60]) as Promise<number>;
        resetGuest();
        expect(x.exports.DirectXFileCreate({} as any,memory,[0x44])).toBe(0);
        const newer=view.getUint32(0x44,true);
        view.setUint32(0x60,0xabcdef01,true);
        finish(new TextEncoder().encode('xof 0302txt 0032\n'));
        expect(await pending).not.toBe(0);
        expect(view.getUint32(0x60,true)).toBe(0xabcdef01);
        expect(handlers.get('d3dxof_file:file_AddRef')({},memory,[newer])).toBe(2);
        expect(x.captureState().objects.length).toBe(1);
    } finally {system.fileSystem=originalFs;}
});
