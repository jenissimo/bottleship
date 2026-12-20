use naga::{back::glsl, front::wgsl, valid, ShaderStage};
use serde_json::{json, Value};
use std::cell::RefCell;

thread_local! {
    static DATA: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn reserve(n: usize) -> *mut u8 {
    DATA.with_borrow_mut(|data| {
        data.resize(n, 0);
        data.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn translate(vertex: bool) -> usize {
    DATA.with_borrow_mut(|data| {
        let result = compile(data, vertex).unwrap_or_else(|e| json!({"error": e}));
        *data = result.to_string().into_bytes();
        data.len()
    })
}

#[no_mangle]
pub extern "C" fn result() -> *const u8 {
    DATA.with_borrow(|data| data.as_ptr())
}

fn compile(data: &[u8], vertex: bool) -> Result<Value, String> {
    let (source, entry_point): (String, String) =
        serde_json::from_slice(data).map_err(|e| e.to_string())?;
    let module = wgsl::parse_str(&source).map_err(|e| e.emit_to_string(&source))?;
    let info = valid::Validator::new(valid::ValidationFlags::all(), valid::Capabilities::empty())
        .validate(&module)
        .map_err(|e| e.emit_to_string(&source))?;
    let mut code = String::new();
    let options = glsl::Options {
        version: glsl::Version::Embedded {
            version: 300,
            is_webgl: true,
        },
        writer_flags: glsl::WriterFlags::ADJUST_COORDINATE_SPACE,
        ..Default::default()
    };
    let pipeline = glsl::PipelineOptions {
        shader_stage: if vertex {
            ShaderStage::Vertex
        } else {
            ShaderStage::Fragment
        },
        entry_point,
        multiview: None,
    };
    let reflection = glsl::Writer::new(
        &mut code,
        &module,
        &info,
        &options,
        &pipeline,
        Default::default(),
    )
    .and_then(|mut w| w.write())
    .map_err(|e| e.to_string())?;
    let binding = |handle: naga::Handle<naga::GlobalVariable>| {
        module.global_variables[handle]
            .binding
            .as_ref()
            .map(|b| [b.group, b.binding])
    };
    let uniforms: Vec<_> = reflection
        .uniforms
        .into_iter()
        .filter_map(|(id, name)| binding(id).map(|key| (name, key)))
        .collect();
    let textures: Vec<_> = reflection
        .texture_mapping
        .into_iter()
        .map(|(name, m)| (name, binding(m.texture), m.sampler.and_then(binding)))
        .collect();
    Ok(json!({ "code": code, "uniforms": uniforms, "textures": textures }))
}
