import type { IModule } from '../core/module';
import type { Process } from '../core/process';
import type { ThunkImplementation } from '../core/thunking/thunk-dispatcher';
import { installComVtable } from '../core/com/install-com-vtable';
import { allocateComObject, freeComObject } from '../core/com/com-memory';
import { readGuidFromMem } from '../core/com/typelib/typelib-types';
import { System } from '../core/system';
import { readXBinary } from './d3dxof/x-binary';
import { readXTemplates, type XTemplate } from './d3dxof/x-templates';
import { isXText, readXTemplateText } from './d3dxof/x-template-text';
import { readXFile } from './d3dxof/x-file';
import { xGuidKey, type XDataObject } from './d3dxof/x-text';
import { savestateParticipants, savestatesEnabled } from '../savestate/participant';
import type { SaveValue } from '../savestate/value-codec';

const BADVALUE=0x88760353, BADALLOC=0x88760356, FILENOTFOUND=0x88760359;
const NOTFOUND=0x88760357, PARSEERROR=0x88760362, BADREFERENCE=0x88760365, NOMORE=0x88760367;
const E_POINTER=0x80004003, E_NOINTERFACE=0x80004002;
const UNKNOWN='00000000-0000-0000-c000-000000000046';
const iid = (n:number) => `3d82ab${n.toString(16)}-62da-11cf-ab39-0020af71e433`;
type Kind='file'|'enum'|'data'|'reference';
type RecordState = { kind:Kind; refs:number; cursor:number; blocks:number[]; templates?:Map<string,XTemplate>;
    objects?:XDataObject[]; node?:XDataObject; names?:Map<string,XDataObject>; ids?:Map<string,XDataObject>; dataPtr?:number; guidPtr?:number };

export class D3dxof implements IModule {
    name='d3dxof'; exports:Record<string,ThunkImplementation>={};
    private process!:Process;
    private tables = new Map<Kind,number>();
    private objects = new Map<number,RecordState>();
    private epoch = 0;
    initialize(process:Process):void {
        this.process=process;
        if (savestatesEnabled()) this.registerSavestate();
        this.exports.DirectXFileCreate=(_ctx,_mem,args)=>{
            const out=args[0]>>>0; if (!this.valid(out,4,true)) return BADVALUE;
            this.put(out,0);
            if (!this.install()) return BADALLOC;
            const p=this.make({kind:'file',refs:1,cursor:0,blocks:[],templates:new Map()});
            if (!p) return BADALLOC; this.put(out,p); return 0;
        };
    }
    reset():void {this.epoch++;this.tables.clear();this.objects.clear();}
    registerSavestate(): () => void {
        return savestateParticipants.add({
            id: 'd3dxof', version: 1, order: 80,
            covers: ['d3dxof','d3dxof_file','d3dxof_enum','d3dxof_data','d3dxof_reference'],
            schema: {tables:'v1',objects:'v1'},
            capture:()=>this.captureState() as unknown as SaveValue,
            restore:value=>this.restoreState(value as unknown as ReturnType<D3dxof['captureState']>),
        });
    }
    private valid(p:number,n:number,write=false):boolean {return !!p && this.process.addressSpace.validateRange(p,n,write?'rw':'r');}
    private view():DataView {const m=this.process.getCurrentMemory();return new DataView(m.buffer,m.byteOffset,m.byteLength);}
    private put(p:number,v:number):void {this.view().setUint32(p,v>>>0,true);}
    private alloc(n:number):number {try{return this.process.memory.alloc(Math.max(n,1),'HEAP','rw')>>>0;}catch{return 0;}}
    private make(state:RecordState):number {
        try { const p=allocateComObject(this.process.memory,this.process.getCurrentMemory(),this.tables.get(state.kind)!);this.objects.set(p,state);return p; }
        catch {return 0;}
    }
    private free(p:number,state:RecordState):void {
        for (const block of state.blocks) this.process.memory.free(block);
        this.objects.delete(p);freeComObject(this.process.memory,p);
    }
    captureState() {
        return {
            tables:[...this.tables],
            objects:[...this.objects].map(([address,state])=>[address,{
                ...state,
                ...(state.templates ? {templates:[...state.templates]} : {}),
                ...(state.names ? {names:[...state.names]} : {}),
                ...(state.ids ? {ids:[...state.ids]} : {}),
            }] as const),
        };
    }
    restoreState(snapshot:ReturnType<D3dxof['captureState']>):void {
        this.epoch++;
        this.objects.clear();this.tables.clear();
        const existing=new Map(snapshot.tables);
        if(existing.size && existing.size!==4)throw new Error('d3dxof: incomplete COM vtables');
        if(existing.size && !this.install(existing))throw new Error('d3dxof: could not restore COM vtables');
        for(const [address,state] of snapshot.objects) {
            const {templates,names,ids,...plain}=state;
            this.objects.set(address,{
                ...plain,
                ...(templates ? {templates:new Map(templates)} : {}),
                ...(names ? {names:new Map(names)} : {}),
                ...(ids ? {ids:new Map(ids)} : {}),
            });
        }
    }
    private install(existing?:Map<Kind,number>):boolean {
        if(this.tables.size===4)return true;
        const specs:Record<Kind,[string,number][]>= {
            file:[['QueryInterface',3],['AddRef',1],['Release',1],['CreateEnumObject',4],['CreateSaveObject',4],['RegisterTemplates',3]],
            enum:[['QueryInterface',3],['AddRef',1],['Release',1],['GetNextDataObject',2],['GetDataObjectById',3],['GetDataObjectByName',3]],
            data:[['QueryInterface',3],['AddRef',1],['Release',1],['GetName',3],['GetId',2],['GetData',4],['GetType',2],['GetNextObject',2],['AddDataObject',2],['AddDataReference',3],['AddBinaryObject',6]],
            reference:[['QueryInterface',3],['AddRef',1],['Release',1],['GetName',3],['GetId',2],['Resolve',2]],
        };
        for(const kind of Object.keys(specs) as Kind[]) {
            const handlers:Record<string,ThunkImplementation>={};
            const methods=specs[kind].map(([name,n])=>{const key=`${kind}_${name}`;
                handlers[key]=(_ctx,_mem,args)=>this.call(kind,name,args);
                return {name:key,argCount:n,stackCleanupBytes:n*4};});
            const result=installComVtable(this.process,{moduleName:`d3dxof_${kind}`,methods,handlers,existingVtableAddr:existing?.get(kind)});
            if(!result)return false;this.tables.set(kind,result.vtableAddr);
        }
        return true;
    }
    private call(kind:Kind,method:string,args:number[]):number|Promise<number> {
        const p=args[0]>>>0, state=this.objects.get(p);
        if(!state || state.kind!==kind)return BADVALUE;
        const a=(i:number)=>args[i]>>>0;
        if(method==='AddRef')return ++state.refs;
        if(method==='Release'){const refs=--state.refs;if(!refs)this.free(p,state);return refs;}
        if(method==='QueryInterface'){
            const riid=a(1),out=a(2);if(!this.valid(out,4,true)||!this.valid(riid,16))return E_POINTER;
            const guid=readGuidFromMem(this.process.getCurrentMemory(),riid);
            const wanted=kind==='file'?iid(0x40):kind==='enum'?iid(0x41):kind==='data'?iid(0x44):iid(0x45);
            const ok=guid===UNKNOWN||guid===wanted||((kind==='data'||kind==='reference')&&guid===iid(0x43));
            this.put(out,ok?p:0);if(!ok)return E_NOINTERFACE;state.refs++;return 0;
        }
        if(kind==='file'&&method==='RegisterTemplates'){
            const ptr=a(1),size=a(2);if(!this.valid(ptr,size))return BADVALUE;
            try{const raw=this.process.getCurrentMemory().slice(ptr,ptr+size);const parsed=readXTemplates(isXText(raw)?readXTemplateText(raw):readXBinary(raw));for(const [k,v] of parsed)state.templates!.set(k,v);return 0;}
            catch{return PARSEERROR;}
        }
        if(kind==='file'&&method==='CreateEnumObject')return this.createEnum(state,a(1),a(2),a(3)).catch(() => PARSEERROR);
        if(kind==='enum'&&method==='GetNextDataObject'){
            const out=a(1);if(!this.valid(out,4,true))return E_POINTER;this.put(out,0);
            const node=state.objects?.[state.cursor];if(!node)return NOMORE;
            const child=this.make({kind:'data',refs:1,cursor:0,blocks:[],node,names:state.names,ids:state.ids,templates:state.templates});
            if(!child)return BADALLOC;state.cursor++;this.put(out,child);return 0;
        }
        if(kind==='enum'&&(method==='GetDataObjectByName'||method==='GetDataObjectById')){
            const out=a(2);if(!this.valid(out,4,true))return E_POINTER;this.put(out,0);
            let node:XDataObject|undefined;
            if(method==='GetDataObjectByName'){
                const name=this.readAnsi(a(1));if(name===null)return BADVALUE;
                node=state.names?.get(name);
            } else {
                const at=a(1);if(!this.valid(at,16))return BADVALUE;
                node=state.ids?.get(xGuidKey(this.process.getCurrentMemory().slice(at,at+16)));
            }
            if(!node)return NOTFOUND;
            const child=this.make({kind:'data',refs:1,cursor:0,blocks:[],node,names:state.names,ids:state.ids,templates:state.templates});
            if(!child)return BADALLOC;this.put(out,child);return 0;
        }
        if(kind==='data'&&method==='GetNextObject'){
            const out=a(1);if(!this.valid(out,4,true))return BADVALUE;this.put(out,0);
            const node=state.node!.children[state.cursor];if(!node)return NOMORE;
            const child='reference' in node
                ? this.make({kind:'reference',refs:1,cursor:0,blocks:[],node:(node.reference?state.names?.get(node.reference):undefined)??(node.id?state.ids?.get(xGuidKey(node.id)):undefined),names:state.names,ids:state.ids,templates:state.templates})
                : this.make({kind:'data',refs:1,cursor:0,blocks:[],node,names:state.names,ids:state.ids,templates:state.templates});
            if(!child)return BADALLOC;state.cursor++;this.put(out,child);return 0;
        }
        if(kind==='reference'&&method==='Resolve'){
            const out=a(1);if(!this.valid(out,4,true))return BADVALUE;this.put(out,0);if(!state.node)return BADREFERENCE;
            const child=this.make({kind:'data',refs:1,cursor:0,blocks:[],node:state.node,names:state.names,ids:state.ids,templates:state.templates});
            if(!child)return BADALLOC;this.put(out,child);return 0;
        }
        if((kind==='data'||kind==='reference')&&method==='GetId'){
            const out=a(1);if(!this.valid(out,16,true))return BADVALUE;
            const id=state.node?.id;
            if(id)this.process.getCurrentMemory().set(id,out);else this.process.getCurrentMemory().fill(0,out,out+16);
            return 0;
        }
        if(kind==='data'&&method==='GetType'){
            const out=a(1);if(!this.valid(out,4,true))return BADVALUE;
            const guid=state.node!.typeGuid ?? state.templates?.get(state.node!.type.toLowerCase())?.guid;if(!guid)return BADVALUE;
            let ptr=state.guidPtr;
            if(!ptr){
                ptr=this.alloc(16);if(!ptr)return BADALLOC;
                state.blocks.push(ptr);
                this.process.getCurrentMemory().set(guid,ptr);
                state.guidPtr=ptr;
            }
            this.put(out,ptr);return 0;
        }
        if((kind==='data'||kind==='reference')&&method==='GetName'){
            const out=a(1),lenp=a(2);if(!this.valid(lenp,4,true))return BADVALUE;
            if(!state.node)return BADREFERENCE;
            const name=state.node.name, bytes=name?new TextEncoder().encode(name+'\0'):new Uint8Array(0);
            if(out){const cap=this.view().getUint32(lenp,true);if(cap<bytes.length || !this.valid(out,Math.max(bytes.length,cap?1:0),true))return BADVALUE;
                if(bytes.length)this.process.getCurrentMemory().set(bytes,out);else if(cap)this.process.getCurrentMemory()[out]=0;}
            this.put(lenp,bytes.length);return 0;
        }
        if(kind==='data'&&method==='GetData'){
            const member=a(1),sizep=a(2),out=a(3);
            if(!this.valid(sizep,4,true)||!this.valid(out,4,true))return BADVALUE;
            const node=state.node!;
            let range={offset:0,size:node.data.length};
            if(member){const mem=this.process.getCurrentMemory();let end=member;
                while(end<mem.length&&mem[end]&&end-member<32768)end++;
                if(end===mem.length||end-member===32768||!this.valid(member,end-member+1))return BADVALUE;
                const name=new TextDecoder('windows-1252').decode(Uint8Array.from(mem.subarray(member,end)));
                const found=node.members.find(m=>m.name===name);if(!found)return BADREFERENCE;range=found;}
            let ptr=state.dataPtr;
            if(!ptr){ptr=this.alloc(node.data.length);if(!ptr)return BADALLOC;state.blocks.push(ptr);
                this.process.getCurrentMemory().set(node.data,ptr);
                for(const s of node.strings){const bytes=s.bytes?Uint8Array.from([...s.bytes,0]):new TextEncoder().encode(s.value+'\0'), str=this.alloc(bytes.length);if(!str)return BADALLOC;
                    state.blocks.push(str);this.process.getCurrentMemory().set(bytes,str);this.put(ptr+s.offset,str);}
                state.dataPtr=ptr;
            }
            this.put(sizep,range.size);this.put(out,ptr+range.offset);return 0;
        }
        return BADVALUE;
    }
    private readAnsi(source:number):string|null{
        if(!source)return null;
        const mem=this.process.getCurrentMemory();let end=source;
        while(end<mem.length&&mem[end]&&end-source<32768)end++;
        if(end===mem.length||end-source===32768||!this.valid(source,end-source+1))return null;
        return new TextDecoder('windows-1252').decode(Uint8Array.from(mem.subarray(source,end)));
    }
    private async createEnum(state:RecordState,source:number,option:number,out:number):Promise<number>{
        if(!this.valid(out,4,true))return BADVALUE;this.put(out,0);
        const epoch=this.epoch;
        let bytes:Uint8Array|null=null;
        if((option&15)===0){
            if(!source)return BADVALUE;const mem=this.process.getCurrentMemory();let end=source;
            while(end<mem.length&&mem[end]&&end-source<32768)end++;
            if(end===mem.length||end-source===32768||!this.valid(source,end-source+1))return BADVALUE;
            const path=new TextDecoder('windows-1252').decode(Uint8Array.from(mem.subarray(source,end)));
            const fs=System.getInstance().fileSystem,h=fs.openSync(path,0x80000000,3);if(!h)return FILENOTFOUND;
            bytes=await fs.read(h,fs.getFileSize(h.path));
        } else if((option&15)===2){
            if(!this.valid(source,8))return BADVALUE;const v=this.view(),ptr=v.getUint32(source,true),len=v.getUint32(source+4,true);
            if(!this.valid(ptr,len))return BADVALUE;bytes=this.process.getCurrentMemory().slice(ptr,ptr+len);
        } else return BADVALUE;
        if(epoch!==this.epoch)return FILENOTFOUND;
        if(!bytes)return FILENOTFOUND;
        if(!this.valid(out,4,true))return BADVALUE;
        try {
            const templates=new Map(state.templates), objects=readXFile(bytes,templates), names=new Map<string,XDataObject>();
            const ids=new Map<string,XDataObject>();
            const collect=(items:XDataObject[])=>{for(const node of items){if(node.name)names.set(node.name,node);if(node.id)ids.set(xGuidKey(node.id),node);
                collect(node.children.filter((c):c is XDataObject=>!('reference' in c)));}};collect(objects);
            const p=this.make({kind:'enum',refs:1,cursor:0,blocks:[],objects,names,ids,templates});if(!p)return BADALLOC;this.put(out,p);return 0;
        }catch{return PARSEERROR;}
    }
}
