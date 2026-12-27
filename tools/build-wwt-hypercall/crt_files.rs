//! fread, fseek, ftell and fgetc of a binary stream whose bytes are in the buffer of its FILE.
//!
//! The FILE is the CRT's `_iobuf` in guest memory. msvcrt.ts fills the buffer, and keeps `BUFFERED` set
//! only while it holds the bytes of the file as they are, with nothing pushed back: the file handle
//! stands behind the buffer then. Everything else is declined, and msvcrt.ts answers it.

use core::ptr::copy;

use super::{byte, put_u32, u32_at, Guest, StubLock};

const LEFT: u32 = 4;
const BASE: u32 = 8;
const FLAG: u32 = 12;
/// The file position behind the buffer.
const END: u32 = 20;
const SIZE: u32 = 24;
const FILE_BYTES: u32 = 32;

const BUFFERED: u32 = 0x0008;
const END_OF_FILE: u32 = 0x0010;

struct Buffer {
    file: u32,
    base: u32,
    next: u32,
    left: u32,
}

impl Buffer {
    unsafe fn open(guest: Guest, file: u32) -> Option<Self> {
        if file == 0 || !guest.span(file, FILE_BYTES, true) {
            return None;
        }
        if u32_at(file + FLAG) & (BUFFERED | END_OF_FILE) != BUFFERED {
            return None;
        }
        let (next, left) = (u32_at(file), u32_at(file + LEFT));
        let (base, size) = (u32_at(file + BASE), u32_at(file + SIZE));
        let used = next.checked_sub(base)?;
        if used > size || left > size - used || !guest.span(base, size, false) {
            return None;
        }
        Some(Self { file, base, next, left })
    }

    unsafe fn take(&self, count: u32) {
        put_u32(self.file, self.next + count);
        put_u32(self.file + LEFT, self.left - count);
    }

    /// The end of the buffer in the file, where a `long` can name it.
    unsafe fn end(&self) -> Option<u32> {
        let end = u32_at(self.file + END);
        (end <= i32::MAX as u32).then_some(end)
    }
}

pub unsafe fn read(guest: Guest, page: u32) -> Option<u32> {
    let (target, size, count) = (guest.arg(0)?, guest.arg(1)?, guest.arg(2)?);
    let file = guest.arg(3)?;
    let bytes = size.checked_mul(count)?;
    if bytes == 0 {
        return None;
    }
    let _lock = StubLock::take(page);
    let buffer = Buffer::open(guest, file)?;
    if bytes > buffer.left || !guest.span(target, bytes, true) {
        return None;
    }
    buffer.take(bytes);
    copy(buffer.next as *const u8, target as *mut u8, bytes as usize);
    Some(count)
}

pub unsafe fn next_byte(guest: Guest, page: u32) -> Option<u32> {
    let file = guest.arg(0)?;
    let _lock = StubLock::take(page);
    let buffer = Buffer::open(guest, file)?;
    if buffer.left == 0 {
        return None;
    }
    buffer.take(1);
    Some(byte(buffer.next) as u32)
}

pub unsafe fn seek(guest: Guest, page: u32) -> Option<u32> {
    let (file, offset, origin) = (guest.arg(0)?, guest.arg(1)? as i32, guest.arg(2)?);
    if origin > 1 {
        return None;
    }
    let _lock = StubLock::take(page);
    let buffer = Buffer::open(guest, file)?;
    let end = i64::from(buffer.end()?);
    let from = if origin == 1 { end - i64::from(buffer.left) } else { 0 };
    let left = end - (from + i64::from(offset));
    let held = i64::from(buffer.next - buffer.base + buffer.left);
    if left < 0 || left > held {
        return None;
    }
    put_u32(file, buffer.base + (held - left) as u32);
    put_u32(file + LEFT, left as u32);
    Some(0)
}

pub unsafe fn tell(guest: Guest, page: u32) -> Option<u32> {
    let file = guest.arg(0)?;
    let _lock = StubLock::take(page);
    let buffer = Buffer::open(guest, file)?;
    Some(buffer.end()? - buffer.left)
}