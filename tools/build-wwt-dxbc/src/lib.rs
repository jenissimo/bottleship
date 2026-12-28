//! Synchronous bridge for d3dgpu-dxbc. The host copies all strings during the call.
use d3dgpu_dxbc::{
    container::sv, decode, BindingType, Clip, ComponentType, Container, Error, Key, Opcode,
    ProgramType, Reflection, RegType, ResourceDim, Shader, SrvKind, TexDim, TexSample, Translation,
};
use std::cell::RefCell;

#[link(wasm_import_module = "dxbc")]
extern "C" {
    fn diagnostic(text: *const u8, length: usize);
    fn source(
        stage: u32,
        wgsl: *const u8,
        size: usize,
        entry: *const u8,
        len: usize,
        varyings: u32,
        driver: u32,
    );
    fn input(name: *const u8, len: usize, index: u32, location: u32, ty: u32);
    fn target(location: u32, ty: u32);
    fn binding(group: u32, index: u32, slot: u32, kind: u32, a: u32, b: u32, c: u32);
}

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn dxbc_reserve(size: usize) -> *mut u8 {
    INPUT.with_borrow_mut(|data| {
        data.resize(size, 0);
        data.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn dxbc_translate(vs_size: usize) {
    INPUT.with_borrow(|data| {
        let (vs, ps) = data.split_at(vs_size);
        if let Err(e) = translate(vs, ps) {
            let message = e.to_string();
            unsafe { diagnostic(message.as_ptr(), message.len()) };
        }
    });
}

fn parse(bytes: &[u8], expected: ProgramType) -> Result<Shader, Error> {
    let container = Container::parse(bytes)?;
    let program = decode::decode(&container.program()?)?;
    if program.ty != expected {
        return Err(Error::Container(format!("expected {expected:?} shader")));
    }
    // Reflection walks declarations for each use. Bound both that work and WGSL indentation.
    let mut declarations = 0;
    let mut blocks = Vec::new();
    for instruction in &program.instructions {
        let op = instruction.op;
        if op.name().starts_with("dcl_") {
            declarations += 1;
        }
        match op {
            Opcode::If => blocks.push(Opcode::EndIf),
            Opcode::Switch => blocks.push(Opcode::EndSwitch),
            Opcode::Loop => blocks.push(Opcode::EndLoop),
            Opcode::EndIf | Opcode::EndSwitch | Opcode::EndLoop if blocks.pop() != Some(op) => {
                return Err(Error::Container("unbalanced shader control flow".into()));
            }
            _ => {}
        }
        if declarations > 512 || blocks.len() > 64 {
            return Err(Error::Unsupported(
                "shader declaration or nesting limit".into(),
            ));
        }
    }
    if !blocks.is_empty() {
        return Err(Error::Container("unterminated shader control flow".into()));
    }
    let r = Reflection::new(
        &program,
        container.input_signature()?,
        container.output_signature()?,
    );
    let indexed: u64 = r
        .indexable_temps
        .iter()
        .map(|&(_, n, _)| u64::from(n))
        .sum();
    if u64::from(r.temps) + indexed > 4096
        || r.icb.len() > 4096
        || r.input_decls
            .iter()
            .chain(&r.output_decls)
            .any(|d| d.reg >= 32)
        || r.cbuffers.iter().any(|&(slot, _)| slot >= 14)
        || r.samplers.iter().any(|&(slot, _)| slot >= 16)
        || r.resources.iter().any(|d| d.slot >= 128)
    {
        return Err(Error::Container("shader register limit exceeded".into()));
    }
    if r.inputs.iter().chain(&r.outputs).any(|e| {
        e.mask == 0
            || e.mask > 15
            || e.component_type == ComponentType::Unknown
            || (e.register >= 32 && e.register != u32::MAX)
    }) || r
        .input_decls
        .iter()
        .any(|d| d.sv.is_none() && r.input_elements(d.reg).next().is_none())
    {
        return Err(Error::Container(
            "missing or invalid shader signature".into(),
        ));
    }
    if !r.uavs.is_empty() || r.resources.iter().any(|d| d.dim == ResourceDim::Buffer) {
        return Err(Error::Unsupported(
            "UAV or typed buffer requires a bound view format".into(),
        ));
    }
    if !r.tgsm.is_empty()
        || r.special_inputs
            .iter()
            .any(|&ty| ty != RegType::InputCoverageMask)
        || r.outputs.iter().any(|e| {
            matches!(
                e.system_value,
                sv::CULL_DISTANCE | sv::VIEWPORT_ARRAY_INDEX | sv::RENDER_TARGET_ARRAY_INDEX
            )
        })
    {
        return Err(Error::Unsupported(
            "unsupported graphics stage declaration".into(),
        ));
    }
    Ok(Shader {
        program,
        reflection: r,
    })
}

fn key(shader: &Shader, clip: Clip) -> Key {
    let srvs = shader
        .reflection
        .resources
        .iter()
        .filter(|r| r.compared)
        .map(|r| (r.slot, SrvKind::Texture { depth: true }))
        .collect();
    Key {
        clip,
        srvs,
        ..Key::default()
    }
}

fn link(vs: &Shader, ps: &Shader, key: &mut Key) -> Result<(), Error> {
    let outputs = &vs.reflection.outputs;
    if !outputs
        .iter()
        .any(|e| e.system_value == sv::POSITION && e.mask == 15)
    {
        return Err(Error::Unsupported(
            "vertex shader has no SV_Position".into(),
        ));
    }
    let slots = ps.linkage();
    // d3dgpu-dxbc zero-fills missing lanes. Reject an incompatible pair before that can happen.
    for el in slots.iter().flat_map(|s| &s.elements) {
        let dst = ps
            .reflection
            .inputs
            .iter()
            .find(|e| e.same_semantic(&el.name, el.index))
            .unwrap();
        let read = dst.rw_mask & dst.mask;
        if read == 0 {
            continue;
        }
        let src = outputs
            .iter()
            .find(|e| e.same_semantic(&el.name, el.index))
            .ok_or_else(|| {
                Error::Unsupported(format!("missing VS output {}{}", el.name, el.index))
            })?;
        // Each side can pack the same semantic into different register lanes.
        let mut lanes = (0..4).filter(|i| src.mask & (1 << i) != 0);
        let missing = (0..4).filter(|i| dst.mask & (1 << i) != 0).any(|d| {
            let s = lanes.next();
            read & (1 << d) != 0 && s.is_none_or(|i| src.rw_mask & (1 << i) != 0)
        });
        if missing || src.component_type != dst.component_type {
            return Err(Error::Unsupported(format!(
                "incompatible VS output {}{}",
                el.name, el.index
            )));
        }
    }
    key.outputs = Some(slots);
    Ok(())
}

fn translate(vs: &[u8], ps: &[u8]) -> Result<(), Error> {
    let vertex = (!vs.is_empty())
        .then(|| parse(vs, ProgramType::Vertex))
        .transpose()?;
    let pixel = (!ps.is_empty())
        .then(|| parse(ps, ProgramType::Pixel))
        .transpose()?;
    let mut clip = Clip::None;
    if let Some(shader) = vertex {
        let n: u32 = shader
            .reflection
            .outputs
            .iter()
            .filter(|e| e.system_value == sv::CLIP_DISTANCE)
            .map(|e| e.mask.count_ones())
            .sum();
        if n > 8 {
            return Err(Error::Unsupported("too many clip distances".into()));
        }
        if n != 0 {
            clip = Clip::Varying(n as u8);
        }
        let mut k = key(&shader, clip);
        if let Some(ref next) = pixel {
            link(&shader, next, &mut k)?;
        }
        publish(0, shader.translate(&k)?);
    }
    if let Some(shader) = pixel {
        publish(1, shader.translate(&key(&shader, clip))?);
    }
    Ok(())
}

fn component(ty: ComponentType) -> u32 {
    match ty {
        ComponentType::Uint => 1,
        ComponentType::Sint => 2,
        ComponentType::Float => 3,
        ComponentType::Unknown => 0,
    }
}

fn publish(stage: u32, t: Translation) {
    // The fixed group assignments are the stage IDs in the bridge ABI.
    unsafe {
        source(
            stage,
            t.wgsl.as_ptr(),
            t.wgsl.len(),
            t.entry.as_ptr(),
            t.entry.len(),
            t.varyings,
            t.wgsl.contains("drv.") as u32,
        );
        for i in t.vertex_inputs {
            input(
                i.name.as_ptr(),
                i.name.len(),
                i.index,
                i.location,
                component(i.ty),
            );
        }
        for (location, ty) in t.targets {
            target(location, component(ty));
        }
        for b in t.bindings {
            let (kind, a, x, y) = match b.ty {
                BindingType::ConstantBuffer { size } => (0, size, 0, 0),
                BindingType::Texture {
                    dim,
                    sample,
                    multisampled,
                } => {
                    let dim = match dim {
                        TexDim::D2 => 0,
                        TexDim::D2Array => 1,
                        TexDim::D3 => 2,
                        TexDim::Cube => 3,
                        TexDim::CubeArray => 4,
                    };
                    let sample = match sample {
                        TexSample::Depth => 0,
                        TexSample::Uint => 1,
                        TexSample::Sint => 2,
                        TexSample::Float => 3,
                    };
                    (1, dim, sample, multisampled as u32)
                }
                BindingType::Sampler { comparison } => (2, comparison as u32, 0, 0),
                BindingType::StorageBuffer { read_only: true } => (3, 0, 0, 0),
                _ => unreachable!("UAVs rejected before translation"),
            };
            binding(b.group, b.binding, b.slot, kind, a, x, y);
        }
    }
}
