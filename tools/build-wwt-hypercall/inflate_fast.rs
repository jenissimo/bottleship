//! inflate_fast of zlib 1.2, for the copy of zlib that a program has linked in (hle-lib/libs/zlib-inflate).
//!
//! It decodes literals and matches, and stops in front of everything else. The end of a block and an
//! error change fields whose place and values differ between the releases of zlib, so the program's own
//! inflate_fast decodes those, from the state that is left here.

use core::ptr::{copy_nonoverlapping, read_unaligned, write_unaligned};

use super::{byte, put_u32, u32_at, Guest};

// z_stream.
const NEXT_IN: u32 = 0;
const AVAIL_IN: u32 = 4;
const NEXT_OUT: u32 = 12;
const AVAIL_OUT: u32 = 16;
const STATE: u32 = 28;
const STREAM_BYTES: u32 = 32;

// inflate_state, counted from wsize: the fields in front of it are not the same in every release.
const WINDOW_SIZE: u32 = 0;
const WINDOW_HELD: u32 = 4;
const WINDOW_NEXT: u32 = 8;
const WINDOW: u32 = 12;
const HOLD: u32 = 16;
const BITS: u32 = 20;
const LENGTHS: u32 = 36;
const DISTANCES: u32 = 40;
const LENGTH_BITS: u32 = 44;
const DISTANCE_BITS: u32 = 48;
const STATE_BYTES: u32 = 52;

/// The caller makes sure of these before every call, and comes back while they hold.
const MIN_INPUT: u32 = 6;
const MAX_MATCH: u32 = 258;
const MAX_DISTANCE: u32 = 0x8000;
/// One symbol of each table with its extra bits.
const PAIR_BITS: u32 = 48;
/// What one call takes at most, so that a long stream does not hold the thread.
const CHUNK: u32 = 0x40000;

const DONE: u32 = 1;
const RUN_ORIGINAL: u32 = 0;

#[derive(Clone, Copy)]
struct Bits {
    hold: u64,
    count: u32,
}

impl Bits {
    /// Every count in the tables is below 16.
    #[inline(always)]
    fn take(&mut self, count: u32) -> u32 {
        let value = self.hold as u32 & ((1 << (count & 15)) - 1);
        self.hold >>= count & 15;
        self.count = self.count.wrapping_sub(count & 15);
        value
    }
}

#[derive(Clone, Copy)]
struct Codes {
    table: u32,
    mask: u32,
    entries: u32,
}

impl Codes {
    unsafe fn open(guest: Guest, table: u32, bits: u32) -> Option<Self> {
        if bits > 10 {
            return None;
        }
        // The fixed tables end with their first level. No table is longer than 1024.
        let entries = if guest.span(table, 4096, false) { 1024 } else { 1 << bits };
        guest.span(table, entries * 4, false).then_some(Self { table, mask: (1 << bits) - 1, entries })
    }

    /// The operation and the value of the next symbol.
    #[inline(always)]
    unsafe fn next(self, bits: &mut Bits) -> (u32, u32) {
        let mut code = u32_at(self.table + 4 * (bits.hold as u32 & self.mask));
        bits.take(code >> 8);
        let operation = code & 0xff;
        if operation != 0 && operation < 16 {
            let index = (code >> 16) + (bits.hold as u32 & ((1 << operation) - 1));
            if index >= self.entries {
                return (0xff, 0);
            }
            code = u32_at(self.table + 4 * index);
            bits.take(code >> 8);
        }
        (code & 0xff, code >> 16)
    }
}

/// The bytes `distance` before `to` once more. They may run into the copy.
#[inline(always)]
unsafe fn repeat(to: u32, distance: u32, length: u32) {
    let from = to - distance;
    if distance >= 8 && length >= 8 {
        let mut i = 0;
        while i + 8 < length {
            write_unaligned((to + i) as *mut u64, read_unaligned((from + i) as *const u64));
            i += 8;
        }
        let last = length - 8;
        write_unaligned((to + last) as *mut u64, read_unaligned((from + last) as *const u64));
        return;
    }
    for i in 0..length {
        *((to + i) as *mut u8) = byte(from + i);
    }
}

/// The third argument is the place of wsize in inflate_state.
pub unsafe fn run(guest: Guest) -> Option<u32> {
    let (stream, start, layout) = (guest.arg(0)?, guest.arg(1)?, guest.arg(2)?);
    if !guest.span(stream, STREAM_BYTES, true) {
        return None;
    }
    let state = u32_at(stream + STATE).checked_add(layout)?;
    if !guest.span(state, STATE_BYTES, true) {
        return None;
    }
    let (input, have) = (u32_at(stream + NEXT_IN), u32_at(stream + AVAIL_IN));
    let (output, left) = (u32_at(stream + NEXT_OUT), u32_at(stream + AVAIL_OUT));
    if have < MIN_INPUT || left < MAX_MATCH {
        return None;
    }
    // What inflate() has written since its caller called it. Older bytes are in the window.
    let written = start.checked_sub(left)?;
    let first = output.checked_sub(written)?;
    let reach = written.min(MAX_DISTANCE);
    if !guest.span(input, have.min(CHUNK), false)
        || !guest.span(output, left.min(CHUNK), true)
        || !guest.span(output - reach, reach, false)
    {
        return None;
    }
    let (window, size) = (u32_at(state + WINDOW), u32_at(state + WINDOW_SIZE));
    let (held, newest) = (u32_at(state + WINDOW_HELD), u32_at(state + WINDOW_NEXT));
    // Without a window the other fields may never have been set.
    if held != 0 && (held > size || newest > size || !guest.span(window, size, false)) {
        return None;
    }
    let mut bits = Bits { hold: 0, count: u32_at(state + BITS) };
    if bits.count > 32 {
        return None;
    }
    bits.hold = u32_at(state + HOLD) as u64 & ((1 << bits.count) - 1);
    let lengths = Codes::open(guest, u32_at(state + LENGTHS), u32_at(state + LENGTH_BITS))?;
    let distances = Codes::open(guest, u32_at(state + DISTANCES), u32_at(state + DISTANCE_BITS))?;

    let input_end = input + have.min(CHUNK);
    let last_start = output + left.min(CHUNK) - MAX_MATCH;
    let (mut from, mut to) = (input, output);
    let mut answer = DONE;
    while to <= last_start {
        if bits.count < PAIR_BITS {
            let ahead = input_end - from;
            if ahead >= 8 {
                // The bits above the count are the next ones already: the same again changes nothing.
                bits.hold |= read_unaligned(from as *const u64) << bits.count;
                let bytes = (63 - bits.count) >> 3;
                from += bytes;
                bits.count += bytes * 8;
            } else {
                if ahead + (bits.count >> 3) < MIN_INPUT {
                    break;
                }
                while bits.count < PAIR_BITS && from < input_end {
                    bits.hold |= (byte(from) as u64) << bits.count;
                    from += 1;
                    bits.count += 8;
                }
            }
        }
        let before = bits;
        let (operation, value) = lengths.next(&mut bits);
        if operation == 0 {
            *(to as *mut u8) = value as u8;
            to += 1;
            continue;
        }
        let length = value + bits.take(operation);
        let (kind, base) = distances.next(&mut bits);
        let distance = base + bits.take(kind);
        let done = to - first;
        let behind = distance.saturating_sub(done);
        if operation >> 4 != 1
            || kind >> 4 != 1
            || length > MAX_MATCH
            || distance == 0
            || distance > MAX_DISTANCE
            || behind > held
            || bits.count > 64
        {
            bits = before;
            answer = RUN_ORIGINAL;
            break;
        }
        let end = to + length;
        if behind != 0 {
            // The window is a ring, and its newest byte is in front of `newest`.
            let wrapped = behind.saturating_sub(newest);
            if wrapped != 0 {
                let bytes = wrapped.min(length);
                copy_nonoverlapping((window + size - wrapped) as *const u8, to as *mut u8, bytes as usize);
                to += bytes;
            }
            let bytes = (behind - wrapped).min(end - to);
            copy_nonoverlapping((window + newest - (behind - wrapped)) as *const u8, to as *mut u8, bytes as usize);
            to += bytes;
        }
        repeat(to, distance, end - to);
        to = end;
    }

    from -= bits.count >> 3;
    bits.count &= 7;
    put_u32(stream + NEXT_IN, from);
    put_u32(stream + AVAIL_IN, have - (from.wrapping_sub(input)));
    put_u32(stream + NEXT_OUT, to);
    put_u32(stream + AVAIL_OUT, left - (to - output));
    put_u32(state + HOLD, bits.hold as u32 & ((1 << bits.count) - 1));
    put_u32(state + BITS, bits.count);
    Some(answer)
}
