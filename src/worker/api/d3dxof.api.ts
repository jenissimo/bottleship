import type { ModuleDescriptor } from './types';

export const d3dxofModule: ModuleDescriptor = {
    name: 'd3dxof',
    functions: [{ name: 'DirectXFileCreate', params: [{name:'out',type:'u32'}], returnType:'u32', callingConvention:'stdcall' }],
};
