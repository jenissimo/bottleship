#![no_std]

#[allow(dead_code)]
#[path = "hypercall-layout.rs"]
mod hypercall_layout;
use hypercall_layout::*;

use core::panic::PanicInfo;
use core::ptr::{copy, read_unaligned, write_bytes, write_unaligned};
use core::sync::atomic::{AtomicU32, AtomicU64, Ordering};

#[panic_handler]
fn panic(_: &PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

// The worker publishes the existing BottleShip CPU-state ABI on each WWT crossing.
// Keep these in sync with CPU_VIEW_OFFSETS and the shared HYPERCALL_PAGE layout.
const REG32: u32 = 64;
const CR0: u32 = 580;
const CR3: u32 = 592;
const CPL: u32 = 612;
const RETIRED: u32 = 664;
const MEMORY_SIZE: u32 = 812;
const FPU_DIRTY: u32 = 632;
const FPU_EMPTY: u32 = 816;
const FPU_TOP: u32 = 1032;
const FPU_REGISTERS: u32 = 1152;
const RELAXED_F80: u32 = 0x7ffe;
const PAGE_MASK: u32 = !0xfff;
const PAGE_PRESENT: u32 = 1;
const PAGE_WRITABLE: u32 = 2;
const PAGE_USER: u32 = 4;
const CR0_PG: u32 = 1 << 31;
const CR0_WP: u32 = 1 << 16;
const SCAN_LIMIT: u32 = 0x10000;

#[link(wasm_import_module = "env")]
extern "C" {
    /// The host republishes the guest clock in the hypercall page if it has aged.
    fn refresh_clock();
    /// A math function of the CRT, by the handler of its cdecl form.
    fn crt_math(operation: u32, x: f64, y: f64) -> f64;
    /// Gives way for a moment while the lock at `address` holds `owner`.
    fn wait_for_lock(address: u32, owner: u32);
    /// Counts a change of an object at changes, and wakes the processors that sleep there.
    fn wake_processors(changes: u32);
    /// Has the host wake a thread that waits for the event slot.
    fn wake_waiters(slot: u32);
    /// Sleeps for at most ms while changes holds seen. Returns 0 if the host wants the processor.
    fn sleep_processor(changes: u32, seen: u32, ms: f64) -> u32;
    /// The thread gave way, and nobody took its place.
    fn yielded();
}

unsafe fn u32_at(address: u32) -> u32 {
    read_unaligned(address as *const u32)
}

unsafe fn u64_at(address: u32) -> u64 {
    read_unaligned(address as *const u64)
}

unsafe fn put_u32(address: u32, value: u32) {
    write_unaligned(address as *mut u32, value);
}

unsafe fn f64_at(address: u32) -> f64 {
    read_unaligned(address as *const f64)
}

unsafe fn byte(address: u32) -> u8 {
    *(address as *const u8)
}

#[derive(Clone, Copy)]
struct Guest {
    regs: u32,
    retired: u32,
    size: u32,
    cr0: u32,
    cr3: u32,
    cpl: u8,
    store_map: u32,
    fpu: X87,
}

impl Guest {
    unsafe fn new(cpu_base: u32, store_map: u32) -> Self {
        Self::with_registers(cpu_base, store_map, cpu_base + REG32, cpu_base + RETIRED)
    }

    unsafe fn with_registers(cpu_base: u32, store_map: u32, regs: u32, retired: u32) -> Self {
        Self {
            regs,
            retired,
            size: u32_at(cpu_base + MEMORY_SIZE),
            cr0: u32_at(cpu_base + CR0),
            cr3: u32_at(cpu_base + CR3),
            cpl: byte(cpu_base + CPL),
            store_map,
            fpu: X87::compatible(cpu_base),
        }
    }

    /// Require the same identity-mapped RAM the translated CPU sees. An executable
    /// or edge store-map page, external physical mapping or unmapped span falls back.
    unsafe fn span(self, addr: u32, len: u32, write: bool) -> bool {
        if len == 0 {
            return true;
        }
        let Some(end) = addr.checked_add(len) else {
            return false;
        };
        if addr < 0x10000 || end > self.size {
            return false;
        }
        let mut required = PAGE_PRESENT;
        if self.cpl == 3 {
            required |= PAGE_USER;
        }
        if write && (self.cpl == 3 || self.cr0 & CR0_WP != 0) {
            required |= PAGE_WRITABLE;
        }
        for page in (addr >> 12)..=((end - 1) >> 12) {
            if write && (self.store_map == 0 || byte(self.store_map + page) != 0) {
                return false;
            }
            if self.cr0 & CR0_PG == 0 {
                continue;
            }
            let pde_addr = (self.cr3 & PAGE_MASK) + (page >> 10) * 4;
            if pde_addr > self.size - 4 {
                return false;
            }
            let pde = u32_at(pde_addr);
            if pde & required != required || pde & (1 << 7) != 0 {
                return false;
            }
            let pte_addr = (pde & PAGE_MASK) + (page & 1023) * 4;
            if pte_addr > self.size - 4 {
                return false;
            }
            let pte = u32_at(pte_addr);
            if pte & required != required || pte & PAGE_MASK != page << 12 {
                return false;
            }
        }
        true
    }

    unsafe fn read32(self, addr: u32) -> Option<u32> {
        self.span(addr, 4, false).then(|| u32_at(addr))
    }

    unsafe fn read_i32(self, addr: i32) -> Result<i32, ()> {
        self.read32(addr as u32).map(|value| value as i32).ok_or(())
    }

    unsafe fn read_i8(self, addr: i32) -> Result<i32, ()> {
        self.unit(addr as u32, 1)
            .map(|value| value as i32)
            .ok_or(())
    }

    unsafe fn read_i16(self, addr: i32) -> Result<i32, ()> {
        self.unit(addr as u32, 2)
            .map(|value| value as i32)
            .ok_or(())
    }

    unsafe fn write_i32(self, addr: i32, value: i32) -> Result<(), ()> {
        if !self.span(addr as u32, 4, true) {
            return Err(());
        }
        put_u32(addr as u32, value as u32);
        Ok(())
    }

    unsafe fn unit(self, addr: u32, width: u32) -> Option<u32> {
        if !self.span(addr, width, false) {
            return None;
        }
        Some(unit_at(addr, width))
    }

    unsafe fn arg(self, n: u32) -> Option<u32> {
        self.read32(u32_at(self.regs + 16).checked_add(4 + 4 * n)?)
    }

    unsafe fn put_arg(self, n: u32, value: u32) {
        let address = u32_at(self.regs + 16) + 4 + 4 * n;
        if self.span(address, 4, true) {
            put_u32(address, value);
        }
    }

    unsafe fn length(self, addr: u32, width: u32) -> Option<u32> {
        let length = self.length_up_to(addr, width, SCAN_LIMIT)?;
        (length < SCAN_LIMIT).then_some(length)
    }

    /// Scan within one checked page at a time. Only misaligned UTF-16 units may
    /// cross a page without joining the neighboring units in the word scan.
    unsafe fn length_up_to(self, start: u32, width: u32, limit: u32) -> Option<u32> {
        let mut chars = 0;
        // For a width of 1 or 2. A division would bring in the panic of core.
        let shift = width >> 1;
        let (low, high) = if width == 1 {
            (0x0101_0101_0101_0101, 0x8080_8080_8080_8080)
        } else {
            (0x0001_0001_0001_0001, 0x8000_8000_8000_8000)
        };
        while chars < limit {
            let addr = start.checked_add(chars * width)?;
            let room = ((0x1000 - (addr & 0xfff)) >> shift).min(limit - chars);
            if room == 0 {
                if self.unit(addr, width)? == 0 {
                    return Some(chars);
                }
                chars += 1;
                continue;
            }
            if !self.span(addr, room * width, false) {
                return None;
            }
            let mut i = 0;
            let word_units = 8 >> shift;
            while i + word_units <= room {
                let word = read_unaligned((addr + i * width) as *const u64);
                let zeroes = word.wrapping_sub(low) & !word & high;
                if zeroes != 0 {
                    return Some(chars + i + (zeroes.trailing_zeros() >> (3 + shift)));
                }
                i += word_units;
            }
            for j in i..room {
                let at = addr + j * width;
                let ch = if width == 1 {
                    byte(at) as u16
                } else {
                    read_unaligned(at as *const u16)
                };
                if ch == 0 {
                    return Some(chars + j);
                }
            }
            chars += room;
        }
        Some(chars)
    }

    unsafe fn compare(
        self,
        left: u32,
        right: u32,
        width: u32,
        fold: bool,
        limit: u32,
    ) -> Option<u32> {
        let bound = limit.min(SCAN_LIMIT);
        let mut i = 0;
        while i < bound {
            let left = left.checked_add(i * width)?;
            let right = right.checked_add(i * width)?;
            // Both strings stay in one checked page each.
            let room = |addr: u32| (0x1000 - (addr & 0xfff)) / width;
            let run = room(left).min(room(right)).min(bound - i);
            // A misaligned UTF-16 unit crosses a page.
            let units = run.max(1);
            if !self.span(left, units * width, false) || !self.span(right, units * width, false) {
                return None;
            }
            for at in 0..units {
                let mut a = unit_at(left + at * width, width);
                let mut b = unit_at(right + at * width, width);
                if fold {
                    a = ascii_lower(a);
                    b = ascii_lower(b);
                }
                if a != b || a == 0 {
                    return Some(a.wrapping_sub(b));
                }
            }
            i += units;
        }
        (limit <= SCAN_LIMIT).then_some(0)
    }

    /// The first `needle`, or with `last` the last one, of the string at
    /// `start`. The terminator belongs to the string.
    unsafe fn find(self, start: u32, width: u32, needle: u32, last: bool) -> Option<u32> {
        if !last && needle != 0 {
            // No page after the match may decide the answer.
            let mut i = 0;
            while i < SCAN_LIMIT {
                let at = start.checked_add(i * width)?;
                let units = ((0x1000 - (at & 0xfff)) / width).clamp(1, SCAN_LIMIT - i);
                if !self.span(at, units * width, false) {
                    return None;
                }
                for unit in 0..units {
                    let ch = unit_at(at + unit * width, width);
                    if ch == needle {
                        return Some(at + unit * width);
                    }
                    if ch == 0 {
                        return Some(0);
                    }
                }
                i += units;
            }
            return None;
        }
        let length = self.length(start, width)?;
        if needle == 0 {
            return Some(start + length * width);
        }
        let found = (0..length).rev().find(|&i| unit_at(start + i * width, width) == needle);
        Some(found.map_or(0, |i| start + i * width))
    }
}

unsafe fn unit_at(addr: u32, width: u32) -> u32 {
    if width == 1 {
        byte(addr) as u32
    } else {
        read_unaligned(addr as *const u16) as u32
    }
}

fn ascii_lower(ch: u32) -> u32 {
    if ch >= b'A' as u32 && ch <= b'Z' as u32 {
        ch + 32
    } else {
        ch
    }
}

// Existing RTTI algorithm with the caller's guarded memory context.
mod heap_slab;
mod inflate_fast;
#[path = "reused/hypercall_rtti.rs"]
mod rtti;
mod crt_files;
mod crt_format;
mod crt_numbers;
mod stub_lock;
use stub_lock::StubLock;

unsafe fn string_copy(guest: Guest, width: u32, append: bool) -> Option<u32> {
    let dst = guest.arg(0)?;
    let src = guest.arg(1)?;
    if dst == 0 || src == 0 {
        return Some(dst);
    }
    let target = if append {
        dst.checked_add(guest.length(dst, width)? * width)?
    } else {
        dst
    };
    let bytes = (guest.length(src, width)? + 1) * width;
    if !guest.span(target, bytes, true) {
        return None;
    }
    if src < target + bytes && target < src + bytes {
        return None;
    }
    copy(src as *const u8, target as *mut u8, bytes as usize);
    Some(dst)
}

/// `strcpy_s` and `strcat_s` for a text that fits. The host answers the errors: they empty the
/// buffer and set errno.
unsafe fn checked_copy(guest: Guest, append: bool) -> Option<u32> {
    let (dst, size, src) = (guest.arg(0)?, guest.arg(1)?, guest.arg(2)?);
    let used = if append { guest.length_up_to(dst, 1, size)? } else { 0 };
    let length = guest.length_up_to(src, 1, size - used)?;
    if length == size - used {
        return None;
    }
    let target = dst + used;
    if !guest.span(target, length + 1, true) {
        return None;
    }
    copy(src as *const u8, target as *mut u8, length as usize);
    *((target + length) as *mut u8) = 0;
    Some(0)
}

unsafe fn counted_copy(guest: Guest, width: u32) -> Option<u32> {
    let dst = guest.arg(0)?;
    let src = guest.arg(1)?;
    let count = guest.arg(2)?;
    if dst == 0 || count == 0 {
        return Some(dst);
    }
    if count > SCAN_LIMIT || !guest.span(dst, count * width, true) {
        return None;
    }
    let chars = guest.length_up_to(src, width, count)?;
    if chars > 0 {
        copy(src as *const u8, dst as *mut u8, (chars * width) as usize);
    }
    if chars < count {
        write_bytes(
            (dst + chars * width) as *mut u8,
            0,
            ((count - chars) * width) as usize,
        );
    }
    Some(dst)
}

/// `_mbsnbcnt` and `_mbsninc`. A byte is a character: the host binds the
/// `_mbs*` names only while the code page has single bytes.
unsafe fn counted_length(guest: Guest, start: u32) -> Option<u32> {
    let count = guest.arg(1)?;
    let length = guest.length_up_to(start, 1, count.min(SCAN_LIMIT))?;
    (length < SCAN_LIMIT || count <= SCAN_LIMIT).then_some(length)
}

unsafe fn interlocked(guest: Guest, handler: u8) -> Option<u32> {
    let addr = guest.arg(0)?;
    if !guest.span(addr, 4, true) {
        return None;
    }
    let value = u32_at(addr);
    let (next, result) = match handler {
        7 => (value.wrapping_add(1), value.wrapping_add(1)),
        8 => (value.wrapping_sub(1), value.wrapping_sub(1)),
        9 => (guest.arg(1)?, value),
        10 => (
            if value == guest.arg(2)? {
                guest.arg(1)?
            } else {
                value
            },
            value,
        ),
        _ => return None,
    };
    put_u32(addr, next);
    Some(result)
}

unsafe fn critical_section(guest: Guest, page: u32, enter: bool) -> Option<u32> {
    let ptr = guest.arg(0)?;
    let thread = u32_at(page + OFF_HC_CURRENT_THREAD_ID);
    if thread == 0 || !guest.span(ptr, 20, true) {
        return None;
    }
    let owner = u32_at(ptr + 12);
    let recursion = u32_at(ptr + 8) as i32;
    if enter {
        if owner == 0 {
            put_u32(ptr + 4, 0);
            put_u32(ptr + 8, 1);
            put_u32(ptr + 12, thread);
        } else if owner == thread {
            put_u32(ptr + 8, recursion.wrapping_add(1) as u32);
        } else {
            return None;
        }
    } else {
        if owner != 0 && owner != thread {
            return None;
        }
        if recursion > 1 {
            put_u32(ptr + 8, (recursion - 1) as u32);
        } else {
            if u32_at(ptr + 16) != 0 {
                return None;
            }
            put_u32(ptr + 4, u32::MAX);
            put_u32(ptr + 8, 0);
            put_u32(ptr + 12, 0);
        }
    }
    Some(0)
}

unsafe fn tls(guest: Guest, page: u32, write: bool) -> Option<u32> {
    let index = guest.arg(0)?;
    if index >= 64 {
        return None;
    }
    let teb = u32_at(page + OFF_HC_TEB_BASE);
    if teb == 0 {
        return None;
    }
    let slot = teb.checked_add(0xe10 + index * 4)?;
    if write {
        if byte(page + OFF_HC_TLS_ALLOCATED + index) == 0 || !guest.span(slot, 4, true) {
            return None;
        }
        put_u32(slot, guest.arg(1)?);
        return Some(1);
    }
    let value = guest.read32(slot)?;
    if !guest.span(teb + 0x34, 4, true) {
        return None;
    }
    put_u32(teb + 0x34, 0);
    put_u32(page + OFF_HC_LAST_ERROR, 0);
    Some(value)
}

unsafe fn substring(guest: Guest, width: u32) -> Option<u32> {
    let haystack = guest.arg(0)?;
    let needle = guest.arg(1)?;
    if haystack == 0 || needle == 0 {
        return Some(0);
    }
    let needle_length = guest.length(needle, width)?;
    if needle_length == 0 {
        return Some(haystack);
    }
    let haystack_length = guest.length(haystack, width)?;
    if needle_length > haystack_length {
        return Some(0);
    }
    // Decline unusually large search budgets to keep a Wasm leaf bounded.
    if (haystack_length as u64) * (needle_length as u64) > 16_000_000 {
        return None;
    }
    for i in 0..=(haystack_length - needle_length) {
        let address = haystack + i * width;
        let mut j = 0;
        while j < needle_length * width && byte(address + j) == byte(needle + j) {
            j += 1;
        }
        if j == needle_length * width {
            return Some(address);
        }
    }
    Some(0)
}

unsafe fn atoi(guest: Guest) -> Option<u32> {
    let mut ptr = guest.arg(0)?;
    if ptr == 0 {
        return Some(0);
    }
    let mut next = guest.unit(ptr, 1)? as u8;
    for _ in 0..SCAN_LIMIT {
        if !matches!(next, b' ' | 0x09..=0x0d) {
            break;
        }
        ptr += 1;
        next = guest.unit(ptr, 1)? as u8;
    }
    if matches!(next, b' ' | 0x09..=0x0d) {
        return None;
    }
    let negative = next == b'-';
    if next == b'+' || negative {
        ptr += 1;
        next = guest.unit(ptr, 1)? as u8;
    }
    let mut value = 0i64;
    for _ in 0..15 {
        if !next.is_ascii_digit() {
            break;
        }
        value = value * 10 + (next - b'0') as i64;
        ptr += 1;
        next = guest.unit(ptr, 1)? as u8;
    }
    if next.is_ascii_digit() {
        return None;
    }
    Some(if negative { -value } else { value } as u32)
}

// Matches hypercall-event-mirror.ts and the original v86 mirror ABI.
const EVENT_VALID: u8 = 0x01;
const EVENT_SIGNALED: u8 = 0x02;
const EVENT_MANUAL: u8 = 0x04;
const EVENT_HAS_WAITERS: u8 = 0x08;
const EVENT_PENDING_WAKE: u8 = 0x10;
const MUTEX_VALID: u32 = 0x8000_0000;
const MUTEX_DECLINE: u32 = 0x6000_0000; // waiter or abandoned
const MUTEX_OWNER: u32 = 0xffff;
const MUTEX_RECURSION: u32 = 0xff_0000;
const WAIT_TIMEOUT: u32 = 0x102;
const INFINITE: u32 = 0xffff_ffff;

/// What came of a thread's request for an object.
enum Object {
    Done(u32),
    /// It has to wait.
    Busy,
    /// The host has to do it.
    Host,
}

/// SetEvent (72), ReleaseMutex (80), WaitForSingleObject (81).
unsafe fn synchronization(guest: Guest, page: u32, id: u8) -> Option<u32> {
    let slot = guest.arg(0)?.checked_sub(0x30000)? >> 2;
    if slot >= 2048 {
        return None;
    }
    let objects = match u32_at(page + OFF_HC_OBJECTS_PAGE) {
        0 => page,
        main_page if id == 81 => return wait_on_processor(guest, page, main_page, slot),
        main_page => main_page,
    };
    match object_request(guest, page, objects, slot, id) {
        Object::Done(result) => Some(result),
        _ => None,
    }
}

/// Looks at the objects this often before it sleeps: to wake a processor takes longer than most waits.
const WAIT_SPINS: u32 = 20_000;
/// After this many microseconds the processor is of more use to another thread.
const WAIT_LIMIT: f64 = 5000.0;

/// WaitForSingleObject for a thread that has a processor to itself. It sleeps there, so neither the
/// wait nor its end needs the scheduler.
unsafe fn wait_on_processor(guest: Guest, page: u32, objects: u32, slot: u32) -> Option<u32> {
    let timeout = guest.arg(1)?;
    let waits = &*((objects + OFF_HC_OBJECT_WAITS) as *const AtomicU32);
    let changes = &*((objects + OFF_HC_OBJECT_CHANGES) as *const AtomicU32);
    waits.fetch_add(1, Ordering::SeqCst);
    put_u32(page + OFF_HC_WAITS_FOR, slot + 1);
    let started = clock_us(page);
    let result = loop {
        // Whoever changes an object after this look at it sees that somebody waits, and counts.
        let seen = changes.load(Ordering::SeqCst);
        match object_request(guest, page, objects, slot, 81) {
            Object::Done(result) => break Some(result),
            Object::Host => break None,
            Object::Busy => {}
        }
        if (0..WAIT_SPINS).any(|_| changes.load(Ordering::Relaxed) != seen) {
            continue;
        }
        let waited = clock_us(page) - started;
        let left = if timeout == INFINITE {
            f64::INFINITY
        } else {
            1000.0 * f64::from(timeout) - waited
        };
        if left <= 0.0 {
            break Some(WAIT_TIMEOUT);
        }
        if waited >= WAIT_LIMIT || !sleep_us(changes, seen, left.min(WAIT_LIMIT - waited)) {
            // The host waits for the rest. The callee owns its arguments.
            if timeout != INFINITE {
                guest.put_arg(1, whole_ms(left));
            }
            break None;
        }
    };
    put_u32(page + OFF_HC_WAITS_FOR, 0);
    waits.fetch_sub(1, Ordering::SeqCst);
    result
}

/// Sleep(ms) for a thread that has a processor to itself.
unsafe fn sleep_on_processor(guest: Guest, page: u32) -> Option<u32> {
    let objects = u32_at(page + OFF_HC_OBJECTS_PAGE);
    let left = 1000.0 * f64::from(guest.arg(0)?);
    if objects == 0 || left > WAIT_LIMIT {
        return None;
    }
    let changes = &*((objects + OFF_HC_OBJECT_CHANGES) as *const AtomicU32);
    let started = clock_us(page);
    loop {
        let seen = changes.load(Ordering::SeqCst);
        let left = left - (clock_us(page) - started);
        if left <= 0.0 {
            return Some(0);
        }
        if !sleep_us(changes, seen, left) {
            guest.put_arg(0, whole_ms(left));
            return None;
        }
    }
}

/// Rounded up: the host waits in milliseconds.
fn whole_ms(us: f64) -> u32 {
    let ms = (us / 1000.0) as u32;
    ms + u32::from(1000.0 * f64::from(ms) < us)
}

/// Returns whether the thread may go on waiting here.
unsafe fn sleep_us(changes: &AtomicU32, seen: u32, time: f64) -> bool {
    sleep_processor(changes.as_ptr() as u32, seen, time / 1000.0) != 0
}

/// The guest's clock.
unsafe fn clock_us(page: u32) -> f64 {
    refresh_clock();
    f64::from(u32_at(page + OFF_HC_PERF_COUNTER_HI)) * 4_294_967_296.0
        + f64::from(u32_at(page + OFF_HC_PERF_COUNTER_LO))
}

/// `objects`: the page of the main CPU, which has the events and mutexes of all processors.
unsafe fn object_request(guest: Guest, page: u32, objects: u32, slot: u32, id: u8) -> Object {
    let _lock = StubLock::take(page);
    let done = object_mirror(guest, page, objects, slot, id).unwrap_or(Object::Host);
    if id != 81
        && matches!(done, Object::Done(_))
        && (*((objects + OFF_HC_OBJECT_WAITS) as *const AtomicU32)).load(Ordering::SeqCst) != 0
    {
        wake_processors(objects + OFF_HC_OBJECT_CHANGES);
    }
    done
}

unsafe fn object_mirror(
    guest: Guest,
    page: u32,
    objects: u32,
    slot: u32,
    id: u8,
) -> Option<Object> {
    let event_address = (objects + OFF_HC_EVENT_TABLE + slot) as *mut u8;
    let flags = *event_address;
    if id == 72 {
        if flags & EVENT_VALID == 0 {
            return None;
        }
        if flags & EVENT_HAS_WAITERS != 0 {
            // Each signal has to release a thread of its own, so one that the host has not seen yet goes first.
            if objects == page || flags & (EVENT_SIGNALED | EVENT_PENDING_WAKE) != 0 {
                return None;
            }
        }
        let counter = u32_at(page + OFF_HC_EVENT_STARVATION_COUNTER);
        let limit = u32_at(page + OFF_HC_EVENT_STARVATION_LIMIT);
        if limit != 0 && counter >= limit {
            put_u32(page + OFF_HC_EVENT_STARVATION_COUNTER, 0);
            return None;
        }
        put_u32(page + OFF_HC_EVENT_STARVATION_COUNTER, counter.wrapping_add(1));
        let wake = if flags & EVENT_MANUAL != 0 {
            EVENT_PENDING_WAKE
        } else {
            0
        };
        *event_address = flags | EVENT_SIGNALED | wake;
        if flags & EVENT_HAS_WAITERS != 0 {
            wake_waiters(slot);
        }
        return Some(Object::Done(1));
    }
    let thread = u32_at(page + OFF_HC_CURRENT_THREAD_ID);
    if thread == 0 || thread > MUTEX_OWNER {
        return None;
    }
    let wait = id == 81;
    let timeout = if wait { guest.arg(1)? } else { 0 };
    let busy = if timeout == 0 {
        Object::Done(WAIT_TIMEOUT)
    } else {
        Object::Busy
    };
    if wait && flags & EVENT_VALID != 0 {
        if flags & (EVENT_MANUAL | EVENT_PENDING_WAKE) != 0 {
            return None;
        }
        if flags & EVENT_SIGNALED == 0 {
            return Some(busy);
        }
        // It belongs to a thread that waited before.
        if flags & EVENT_HAS_WAITERS != 0 {
            return None;
        }
        *event_address = flags & !EVENT_SIGNALED;
        return Some(Object::Done(0));
    }
    let mirror = u32_at(objects + OFF_HC_MUTEX_MIRROR_PTR);
    if mirror == 0 {
        return None;
    }
    let address = mirror.checked_add(4 * slot)?;
    if !guest.span(address, 4, true) {
        return None;
    }
    let mutex = u32_at(address);
    if mutex & MUTEX_VALID == 0 || mutex & MUTEX_DECLINE != 0 {
        return None;
    }
    let owner = mutex & MUTEX_OWNER;
    let recursion = (mutex & MUTEX_RECURSION) >> 16;
    if wait {
        if owner == 0 {
            put_u32(address, MUTEX_VALID | thread | (1 << 16));
        } else if owner == thread {
            if recursion == 255 {
                return None;
            }
            put_u32(address, MUTEX_VALID | owner | ((recursion + 1) << 16));
        } else {
            return Some(busy);
        }
        return Some(Object::Done(0));
    }
    if owner != thread {
        return None;
    }
    let next = if recursion > 1 {
        (mutex & !MUTEX_RECURSION) | ((recursion - 1) << 16)
    } else {
        mutex & !(MUTEX_OWNER | MUTEX_RECURSION)
    };
    put_u32(address, next);
    Some(Object::Done(1))
}
/// The x87 stack as doubles, in the compatibility state or in the state of a translated CPU.
#[derive(Clone, Copy)]
struct X87 {
    top: u32,
    /// The address of a byte with a bit per register, and its value when all are empty.
    tags: u32,
    empty: u8,
    registers: u32,
    /// Bytes per register. The compatibility state has 80-bit ones with a mark on those that hold a double.
    size: u32,
    /// In the compatibility state the flag for changed registers. In the translated CPU a bit for each
    /// register whose integer it also keeps, or 0.
    note: u32,
}

impl X87 {
    unsafe fn compatible(cpu_base: u32) -> Self {
        Self {
            top: cpu_base + FPU_TOP,
            tags: cpu_base + FPU_EMPTY,
            empty: 0xff,
            registers: cpu_base + FPU_REGISTERS,
            size: 16,
            note: cpu_base + FPU_DIRTY,
        }
    }

    /// None where the host does not know the fields.
    unsafe fn translated(config: u32, cpu: u32) -> Option<Self> {
        let [top, tags, registers, integers] = [24, 28, 32, 36].map(|field| u32_at(config + field));
        (top != 0).then(|| Self {
            top: cpu + top,
            tags: cpu + tags,
            empty: 0,
            registers: cpu + registers,
            size: 8,
            note: if integers == 0 { 0 } else { cpu + integers },
        })
    }

    /// The register that is `n` below the top.
    unsafe fn index(self, n: u8) -> u8 {
        byte(self.top).wrapping_add(n) & 7
    }

    unsafe fn in_use(self, index: u8) -> bool {
        (byte(self.tags) ^ self.empty) & (1 << index) != 0
    }

    unsafe fn get(self, n: u8) -> Option<f64> {
        let index = self.index(n);
        let register = self.registers + self.size * u32::from(index);
        if !self.in_use(index) || (self.size == 16 && u32_at(register + 8) != RELAXED_F80) {
            return None;
        }
        Some(f64_at(register))
    }

    unsafe fn put(self, value: f64) {
        let index = self.index(0);
        let register = self.registers + self.size * u32::from(index);
        write_unaligned(register as *mut f64, value);
        if self.size == 16 {
            put_u32(register + 8, RELAXED_F80);
            *(self.note as *mut u8) = 1;
        } else if self.note != 0 {
            *(self.note as *mut u8) &= !(1 << index);
        }
    }

    unsafe fn pop(self) {
        let index = self.index(0);
        *(self.tags as *mut u8) ^= 1 << index;
        *(self.top as *mut u8) = (index + 1) & 7;
        if self.size == 16 {
            *(self.note as *mut u8) = 1;
        }
    }

    /// None when the stack is full.
    unsafe fn push(self, value: f64) -> Option<()> {
        let index = self.index(7);
        if self.in_use(index) {
            return None;
        }
        *(self.tags as *mut u8) ^= 1 << index;
        *(self.top as *mut u8) = index;
        self.put(value);
        Some(())
    }
}

unsafe fn float_to_integer(guest: Guest) -> Option<u32> {
    let value = guest.fpu.get(0)? as i64;
    guest.fpu.pop();
    put_u32(guest.regs + 8, (value >> 32) as u32);
    Some(value as u32)
}

/// The CRT's math functions. Those with a `_CI` name have their operands on the x87 stack and replace
/// them with the result; the others take doubles from the stack and push it.
unsafe fn math(guest: Guest, id: u8) -> Option<u32> {
    let operation = match id {
        18..=26 => id + 12,
        27..=29 => id + 14,
        _ => id,
    };
    let two = matches!(operation, 41..=43);
    let intrinsic = operation != id;
    let (x, y) = if intrinsic {
        let last = guest.fpu.get(0)?;
        if two { (guest.fpu.get(1)?, last) } else { (last, 0.0) }
    } else {
        let arguments = u32_at(guest.regs + 16).checked_add(4)?;
        if !guest.span(arguments, if two { 16 } else { 8 }, false) {
            return None;
        }
        (f64_at(arguments), if two { f64_at(arguments + 8) } else { 0.0 })
    };
    let result = if operation == 40 { x.abs() } else { crt_math(u32::from(operation), x, y) };
    if intrinsic {
        if two {
            guest.fpu.pop();
        }
        guest.fpu.put(result);
    } else {
        guest.fpu.push(result)?;
    }
    Some(0)
}
unsafe fn performance_counter(guest: Guest, page: u32, frequency: bool) -> Option<u32> {
    let ptr = guest.arg(0)?;
    if ptr == 0 {
        return Some(0);
    }
    if !guest.span(ptr, 8, true) {
        return None;
    }
    let value = if frequency {
        u64_at(page + OFF_HC_PERF_FREQ_LO)
    } else {
        shown_us(guest.retired, page)
    };
    put_u32(ptr, value as u32);
    put_u32(ptr + 4, (value >> 32) as u32);
    Some(1)
}

/// The time in microseconds that a guest may see: never before what it has seen on any processor.
/// Each has a page of its own, and the page of the main CPU keeps the latest time of all. The
/// number of the setting is above the time there: once the clock was set, all before it is past.
unsafe fn shown_us(retired: u32, page: u32) -> u64 {
    const TIME_BITS: u32 = 48;
    const TIME: u64 = (1 << TIME_BITS) - 1;
    let now = u64_at(page + OFF_HC_PERF_COUNTER_LO).wrapping_add(delta_us(retired, page) as u64);
    let now = (u32_at(page + OFF_HC_CLOCK_SETTING) as u64) << TIME_BITS | now & TIME;
    let shared = match u32_at(page + OFF_HC_OBJECTS_PAGE) {
        0 => page,
        main => main,
    };
    let latest = &*((shared + OFF_HC_LATEST_TIME) as *const AtomicU64);
    let mut seen = latest.load(Ordering::SeqCst);
    while now > seen {
        match latest.compare_exchange_weak(seen, now, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => return now & TIME,
            Err(other) => seen = other,
        }
    }
    seen & TIME
}

unsafe fn delta_us(retired: u32, page: u32) -> u32 {
    u32_at(retired)
        .wrapping_sub(u32_at(page + OFF_HC_INSN_AT_TIME_UPDATE))
        .checked_div(u32_at(page + OFF_HC_MIPS_ESTIMATE))
        .unwrap_or(0)
}

#[path = "reused/eagl_apply.rs"]
mod eagl_apply;
#[path = "reused/eagl_token.rs"]
mod eagl_token;

#[inline]
fn ftol_low32(value: f64) -> u32 {
    if !value.is_finite() || value >= 9223372036854775808.0 || value < -9223372036854775808.0 {
        0
    } else {
        (value as i64) as u32
    }
}

/// EAGL shader-constant converter (handler 128 in hypercall_eagl.rs).
/// Preflight all source/destination pages before mutating the guest so a
/// guard miss can fall through to the original conversion.
unsafe fn eagl_shader_constants(guest: Guest) -> Option<u32> {
    let desc = guest.arg(0)?;
    let dst = guest.arg(1)?;
    let src = guest.arg(2)?;
    let count = guest.arg(3)?;
    let mode = guest.read32(desc)?;
    let rows = guest.read32(desc.checked_add(0x14)?)?;
    let cols = guest.read32(desc.checked_add(0x18)?)?;
    if !(1..=3).contains(&mode) {
        return Some(0x8876086c);
    }
    if rows > 16 || cols > 16 || count > 4096 {
        return None;
    }
    let r = rows.min(4);
    let c = cols.min(4);
    if count == 0 || r == 0 || c == 0 {
        return Some(0);
    }
    let dst_stride = rows * cols * 4;
    let src_len = (count - 1) * 64 + (r - 1) * 16 + c * 4;
    let dst_len = (count - 1) * dst_stride + (r - 1) * cols * 4 + c * 4;
    if !guest.span(src, src_len, false) || !guest.span(dst, dst_len, true) {
        return None;
    }
    for i in 0..count {
        for row in 0..r {
            for col in 0..c {
                let bits = u32_at(src + i * 64 + row * 16 + col * 4);
                let value = if mode == 3 {
                    bits
                } else {
                    let truncated = ftol_low32(f32::from_bits(bits) as f64);
                    if mode == 2 {
                        truncated
                    } else {
                        (truncated != 0) as u32
                    }
                };
                put_u32(dst + i * dst_stride + (row * cols + col) * 4, value);
            }
        }
    }
    Some(0)
}

#[no_mangle]
pub unsafe extern "C" fn guest_span_readable(cpu_base: u32, address: u32, len: u32) -> u32 {
    Guest::new(cpu_base, 0).span(address, len, false) as u32
}

unsafe fn handle(guest: Guest, page: u32, id: u8) -> Option<u32> {
    match id {
        3 | 4 => performance_counter(guest, page, id == 4),
        5 => Some(u32_at(page + OFF_HC_LAST_ERROR)),
        6 => {
            let value = guest.arg(0)?;
            let teb = u32_at(page + OFF_HC_TEB_BASE);
            if teb == 0 || !guest.span(teb.checked_add(0x34)?, 4, true) {
                return None;
            }
            put_u32(teb + 0x34, value);
            put_u32(page + OFF_HC_LAST_ERROR, value);
            Some(0)
        }
        7..=10 => interlocked(guest, id),
        11 | 12 => critical_section(guest, page, id == 11),
        13 => Some(0),
        14 | 15 => {
            let ptr = guest.arg(if id == 14 { 1 } else { 0 })?;
            if !guest.span(ptr, 8, true) {
                return None;
            }
            let (x, y) = if id == 14 {
                (
                    u32_at(ptr).wrapping_sub(u32_at(page + OFF_HC_WINDOW_X)),
                    u32_at(ptr + 4).wrapping_sub(u32_at(page + OFF_HC_WINDOW_Y)),
                )
            } else {
                (u32_at(page + OFF_HC_CURSOR_X), u32_at(page + OFF_HC_CURSOR_Y))
            };
            put_u32(ptr, x);
            put_u32(ptr + 4, y);
            Some(1)
        }
        16 => {
            let counter = u32_at(page + OFF_HC_PEEK_STARVATION_COUNTER);
            if counter >= u32_at(page + OFF_HC_PEEK_STARVATION_LIMIT) || u32_at(page + OFF_HC_MSG_QUEUE_FLAG) != 0 {
                put_u32(page + OFF_HC_PEEK_STARVATION_COUNTER, 0);
                return None;
            }
            put_u32(page + OFF_HC_PEEK_STARVATION_COUNTER, counter + 1);
            Some(0)
        }
        17 => float_to_integer(guest),
        18..=45 => math(guest, id),
        51 | 58 => {
            let start = guest.arg(0)?;
            if start == 0 {
                Some(0)
            } else {
                guest.length(start, if id == 51 { 2 } else { 1 })
            }
        }
        52 | 53 | 60 => string_copy(guest, if id == 60 { 1 } else { 2 }, id == 53),
        54 | 59 | 61 => guest.compare(
            guest.arg(0)?,
            guest.arg(1)?,
            if id == 54 { 2 } else { 1 },
            id != 59,
            u32::MAX,
        ),
        55 => {
            let start = guest.arg(0)?;
            if start == 0 {
                return Some(0);
            }
            guest.find(start, 2, guest.arg(1)? & 0xffff, false)
        }
        56 | 57 | 62 | 84 | 85 => {
            let first = guest.arg(0)?;
            let second = guest.arg(1)?;
            let len = guest.arg(2)?;
            if len > 0x0100_0000 {
                return None;
            }
            match id {
                56 | 84 => {
                    if !guest.span(first, len, true) || !guest.span(second, len, false) {
                        return None;
                    }
                    if len != 0 {
                        copy(second as *const u8, first as *mut u8, len as usize);
                    }
                    Some(first)
                }
                57 => {
                    if !guest.span(first, len, true) {
                        return None;
                    }
                    if len != 0 {
                        write_bytes(first as *mut u8, second as u8, len as usize);
                    }
                    Some(first)
                }
                62 => {
                    if !guest.span(first, len, false) || !guest.span(second, len, false) {
                        return None;
                    }
                    for i in 0..len {
                        let diff = byte(first + i) as i32 - byte(second + i) as i32;
                        if diff != 0 {
                            return Some(diff as u32);
                        }
                    }
                    Some(0)
                }
                _ => {
                    if !guest.span(first, len, false) {
                        return None;
                    }
                    for i in 0..len {
                        if byte(first + i) == second as u8 {
                            return Some(first + i);
                        }
                    }
                    Some(0)
                }
            }
        }
        63 => {
            if guest.arg(0)? != 0 {
                return sleep_on_processor(guest, page);
            }
            if u32_at(page + OFF_HC_HAS_RUNNABLE_PEERS) == 0 {
                yielded();
                return Some(0);
            }
            let counter = u32_at(page + OFF_HC_SLEEP_STARVATION_COUNTER);
            if counter >= u32_at(page + OFF_HC_SLEEP_STARVATION_LIMIT) {
                put_u32(page + OFF_HC_SLEEP_STARVATION_COUNTER, 0);
                return None;
            }
            put_u32(page + OFF_HC_SLEEP_STARVATION_COUNTER, counter + 1);
            Some(0)
        }
        64 | 86 => tls(guest, page, id == 86),
        65 => {
            let seed = u32_at(page + OFF_HC_RAND_SEED)
                .wrapping_mul(214013)
                .wrapping_add(2531011);
            put_u32(page + OFF_HC_RAND_SEED, seed);
            Some((seed >> 16) & 0x7fff)
        }
        66 | 75 => substring(guest, if id == 66 { 2 } else { 1 }),
        67 | 74 => {
            let count = guest.arg(2)?;
            let limit = if id == 67 && count == 0 {
                SCAN_LIMIT
            } else {
                count
            };
            guest.compare(
                guest.arg(0)?,
                guest.arg(1)?,
                if id == 67 { 2 } else { 1 },
                true,
                limit,
            )
        }
        76 => atoi(guest),
        68 | 92 => counted_copy(guest, if id == 68 { 2 } else { 1 }),
        70 | 71 => heap_slab::dispatch(guest, page, id == 70),
        72 | 80 | 81 => synchronization(guest, page, id),
        73 => {
            let tid = u32_at(page + OFF_HC_CURRENT_THREAD_ID);
            (tid != 0).then_some(tid)
        }
        77 => {
            use rtti::RtDynamicCastResult;
            match rtti::rt_dynamic_cast(
                guest,
                guest.arg(0)?,
                guest.arg(1)? as i32,
                guest.arg(2)?,
                guest.arg(3)?,
                guest.arg(4)? as i32,
            ) {
                RtDynamicCastResult::Success(addr) => Some(addr),
                RtDynamicCastResult::FailNull => Some(0),
                RtDynamicCastResult::FailBadCast => None,
            }
        }
        78 | 79 => {
            let ptr = guest.arg(0)?;
            let size = guest.arg(1)?;
            if size == 0 {
                return Some(0);
            }
            if ptr == 0 || u64::from(ptr) + u64::from(size) > u64::from(guest.size) {
                return Some(1);
            }
            guest.span(ptr, size, false).then_some(0)
        }
        82 => Some(u32_at(page + OFF_HC_CAPTURE_HWND)),
        83 => {
            let handle = guest.arg(0)?;
            for i in 0..32 {
                let entry = page + OFF_HC_THREAD_SUSPEND + 8 * i;
                let candidate = u32_at(entry);
                if candidate == 0 {
                    break;
                }
                if candidate == handle {
                    return (u32_at(entry + 4) == 0).then_some(0);
                }
            }
            None
        }
        128 => eagl_shader_constants(guest),
        129..=131 => eagl_apply::dispatch_apply(guest, id),
        // _mbslen has no answer for NULL. The host reports it.
        87 => guest.length(guest.arg(0)?, 1),
        88 => counted_length(guest, guest.arg(0)?),
        89 => {
            let start = guest.arg(0)?;
            if start == 0 {
                return Some(0);
            }
            Some(start + counted_length(guest, start)?)
        }
        90 => {
            let start = guest.arg(0)?;
            Some(if start == 0 { 0 } else { start.wrapping_add(1) })
        }
        91 => guest.compare(
            guest.arg(0)?,
            guest.arg(1)?,
            1,
            false,
            guest.arg(2)?,
        ),
        93 | 94 => guest.find(guest.arg(0)?, 1, guest.arg(1)? & 0xff, id == 94),
        95 | 96 => crt_numbers::double(guest, id == 96),
        97 | 98 => crt_numbers::integer(guest, id == 98),
        99 => crt_numbers::scan(guest),
        100 | 101 => crt_numbers::integer_text(guest, id == 101),
        102 | 103 => checked_copy(guest, id == 103),
        104 => crt_files::read(guest, page),
        105 => crt_files::seek(guest, page),
        106 => crt_files::tell(guest, page),
        107 => crt_files::next_byte(guest, page),
        // The odd ones take their values as a va_list.
        108 | 109 => crt_format::unbounded(guest, id == 109),
        110 | 111 => crt_format::counted(guest, id == 111),
        112 | 113 => crt_format::checked(guest, id == 113),
        114 | 115 => crt_format::checked_counted(guest, id == 115),
        116 | 117 => crt_format::measured(guest, id == 117),
        118 | 119 => heap_slab::crt(guest, page, id == 118),
        // SwitchToThread. Where nobody else is ready, it answers FALSE and the thread goes on.
        120 => {
            if u32_at(page + OFF_HC_HAS_RUNNABLE_PEERS) != 0 {
                return None;
            }
            yielded();
            Some(0)
        }
        132 => eagl_token::dispatch(guest, page),
        135 => inflate_fast::run(guest),
        _ => None,
    }
}

const NO_RETIRED: u32 = u32::MAX;

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    1
}

#[no_mangle]
pub extern "C" fn supports_handler(id: u32) -> u32 {
    matches!(id, 1 | 3..=45 | 51..=68 | 70..=120 | 128..=132 | 135) as u32
}

#[no_mangle]
pub unsafe extern "C" fn dispatch(
    page: u32,
    store_map: u32,
    cpu_base: u32,
    function_id: u32,
) -> u32 {
    let handler = lookup_handler(page, function_id);
    if handler == 0 {
        return 0;
    }
    if handler == 1 {
        record_success(
            page,
            handler,
            cpu_base + REG32,
            tick_count(page, cpu_base + RETIRED),
        );
        return 1;
    }
    dispatch_handler(Guest::new(cpu_base, store_map), page, handler) as u32
}

/// Called directly from a translated OUT. The host-created config holds offsets
/// for [hypercall page, store map, compatibility state, WWT GPR, WWT retired,
/// whether it runs on the wall clock, WWT FPU_TOP, FPU_TAG, FPU_ST, FPU_I64_VALID].
/// Where WWT counts no instructions, retired is NO_RETIRED, and the count is
/// that of the compatibility state.
/// Return 0 when this is not an integer hypercall, -1 when it declines, 1 on success.
#[no_mangle]
pub unsafe extern "C" fn dispatch_integer_native(config: u32, wwt_cpu: u32) -> i32 {
    let page = u32_at(config);
    let regs = wwt_cpu + u32_at(config + 12);
    if u32_at(regs + 8) & 0xffff != 0xb077 {
        return 0;
    }
    let handler = lookup_handler(page, u32_at(regs));
    let fpu = X87::translated(config, wwt_cpu);
    if handler == 0 || (fpu.is_none() && matches!(handler, 17..=45 | 95 | 96)) {
        return 0;
    }
    let store_map = u32_at(config + 4);
    let cpu_base = u32_at(config + 8);
    let retired = match u32_at(config + 16) {
        NO_RETIRED => cpu_base + RETIRED,
        offset => wwt_cpu + offset,
    };
    let before = u32_at(retired);
    put_u32(retired, before.wrapping_add(1));
    // ABI11 calibrates RDTSC against the Win32 clocks. The host refreshes both
    // clocks on these reads, including when Chromium throttles the ticker. It
    // anchors them to the retired count of the compatibility state.
    if u32_at(config + 20) != 0 && matches!(handler, 1 | 3) {
        put_u32(cpu_base + RETIRED, u32_at(retired));
        refresh_clock();
    }
    if handler == 1 {
        record_success(page, handler, regs, tick_count(page, retired));
        return 1;
    }
    let mut guest = Guest::with_registers(cpu_base, store_map, regs, retired);
    if let Some(fpu) = fpu {
        guest.fpu = fpu;
    }
    if dispatch_handler(guest, page, handler) {
        1
    } else {
        put_u32(retired, before);
        -1
    }
}

unsafe fn lookup_handler(page: u32, function_id: u32) -> u8 {
    if function_id == 0 || function_id >= HC_DISPATCH_LIMIT || u32_at(page + OFF_HC_ENABLED) == 0 {
        return 0;
    }
    let offset = if function_id < HC_DISPATCH_BASE_COUNT {
        OFF_HC_DISPATCH_TABLE + function_id
    } else {
        OFF_HC_DISPATCH_TABLE_EXT + function_id - HC_DISPATCH_BASE_COUNT
    };
    let handler = byte(page + offset);
    if supports_handler(handler as u32) != 0 {
        handler
    } else {
        0
    }
}

#[inline]
unsafe fn tick_count(page: u32, retired: u32) -> u32 {
    let published = u64_at(page + OFF_HC_PERF_COUNTER_LO);
    let now = shown_us(retired, page);
    let passed = if now == published { 0 } else { (now / 1000).wrapping_sub(published / 1000) };
    u32_at(page + OFF_HC_TICK_COUNT).wrapping_add(passed as u32)
}

#[inline]
unsafe fn record_success(page: u32, handler: u8, regs: u32, eax: u32) {
    let counter = page + OFF_HC_HANDLER_CALLS + 4 * handler as u32;
    put_u32(counter, u32_at(counter).saturating_add(1));
    put_u32(regs, eax);
    put_u32(page + OFF_HC_CALL_COUNT, u32_at(page + OFF_HC_CALL_COUNT).wrapping_add(1));
}

unsafe fn dispatch_handler(guest: Guest, page: u32, handler: u8) -> bool {
    if let Some(eax) = handle(guest, page, handler) {
        record_success(page, handler, guest.regs, eax);
        return true;
    }
    let counter = page + OFF_HC_HANDLER_FALLBACKS + 4 * handler as u32;
    put_u32(counter, u32_at(counter).saturating_add(1));
    false
}
