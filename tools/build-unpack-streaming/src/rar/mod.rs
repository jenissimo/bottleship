mod ppmd;
use super::unpack_read;
use ppmd::{ByteSource, ModelPPM};

const CHUNK: usize = 64 * 1024;

/// Packed bytes, pulled from the caller chunk by chunk.
struct Input { data: Vec<u8>, pos: usize, truncated: bool }

impl Input {
    fn load(&mut self) {
        self.data.resize(CHUNK, 0);
        let loaded = unsafe { unpack_read(self.data.as_mut_ptr(), CHUNK as u32) };
        self.data.truncate(loaded as usize);
        self.pos = 0;
    }
}

impl ByteSource for Input {
    fn get_char(&mut self) -> u8 {
        if self.pos == self.data.len() { self.load(); }
        match self.data.get(self.pos) {
            Some(&byte) => { self.pos += 1; byte }
            None => { self.truncated = true; 0 }
        }
    }
}

pub struct Session { input: Input, model: ModelPPM, escape: u8 }

#[no_mangle]
pub extern "C" fn rar_ppm_new() -> *mut Session {
    let input = Input { data: Vec::new(), pos: 0, truncated: false };
    Box::into_raw(Box::new(Session { input, model: ModelPPM::new(), escape: 2 }))
}

/// Start a coding block with the bytes that `unpack_read` gives next.
/// Return its escape symbol, or a negative error.
#[no_mangle]
pub unsafe extern "C" fn rar_ppm_start(session: *mut Session) -> i32 {
    let s = &mut *session;
    s.input.truncated = false;
    s.input.load();
    let &[flags, model_size, ..] = s.input.data.as_slice() else { return -3; };
    if flags & 0x80 == 0 || (flags & 0x20 != 0 && model_size >= 64) { return -6; }
    if !s.model.decode_init(&mut s.input, &mut s.escape) || s.input.truncated { return -3; }
    s.escape.into()
}

/// Return the next symbol, or a negative number when the data is corrupt or too short.
#[no_mangle]
pub unsafe extern "C" fn rar_ppm_next(session: *mut Session) -> i32 {
    let s = &mut *session;
    let symbol = s.model.decode_char(&mut s.input);
    if s.input.truncated { -1 } else { symbol }
}

/// How many pulled bytes the block has not used.
#[no_mangle]
pub unsafe extern "C" fn rar_ppm_unread(s: *const Session) -> usize { (*s).input.data.len() - (*s).input.pos }

#[no_mangle]
pub unsafe extern "C" fn rar_ppm_free(s: *mut Session) { drop(Box::from_raw(s)); }
