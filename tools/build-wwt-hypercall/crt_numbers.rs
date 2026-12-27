//! Numbers in guest text by the rules of the Microsoft CRT: atof, strtod, strtol, strtoul, sscanf and _itoa.
//! crt-number-text.ts, crt-scanf.ts and crt-conv.ts give the same answers and take what is declined here:
//! an error that sets errno, a byte that needs the code page, a number that takes more than one rounding,
//! a rare conversion. They start over, so a scan may decline after it has stored something.

use super::*;

/// Guest bytes that are read one after another, checked once per page.
pub struct Text {
    guest: Guest,
    start: u32,
    end: u32,
}

impl Text {
    pub fn new(guest: Guest) -> Self {
        Self { guest, start: 0, end: 0 }
    }

    pub unsafe fn at(&mut self, address: u32) -> Option<u8> {
        if address < self.start || address >= self.end {
            let end = (address | 0xfff).checked_add(1)?;
            if !self.guest.span(address, end - address, false) {
                return None;
            }
            if address != self.end {
                self.start = address;
            }
            self.end = end;
        }
        Some(byte(address))
    }

    /// Like the end of the text from `limit` on.
    unsafe fn before(&mut self, address: u32, limit: u32) -> Option<u8> {
        if address < limit { self.at(address) } else { Some(0) }
    }

    unsafe fn skip_space(&mut self, mut address: u32) -> Option<u32> {
        while is_space(self.at(address)?) {
            address += 1;
        }
        Some(address)
    }
}

fn is_space(unit: u8) -> bool {
    matches!(unit, b' ' | 0x09..=0x0d)
}

fn is_sign(unit: u8) -> bool {
    matches!(unit, b'+' | b'-')
}

/// 36 for what is no digit in any base.
fn digit_of(unit: u8) -> u32 {
    (unit as char).to_digit(36).unwrap_or(36)
}

/// The decimal number at `start` and the address behind it, which is `start` if there is none. It takes at
/// most `room` characters. Up to 2^53 and with a power of ten that a double holds, the value is rounded
/// once, so it is the nearest double.
unsafe fn decimal(text: &mut Text, start: u32, room: u32, fortran: bool) -> Option<(f64, u32)> {
    const EXACT: u64 = 1 << 53;
    let limit = start.saturating_add(room);
    let mut at = start;
    let mut unit = text.before(at, limit)?;
    let negative = unit == b'-';
    if is_sign(unit) {
        at += 1;
        unit = text.before(at, limit)?;
    }
    let (mut mantissa, mut exponent, mut found, mut fraction) = (0u64, 0i32, false, false);
    loop {
        if unit.is_ascii_digit() {
            found = true;
            let digit = u64::from(unit - b'0');
            if mantissa < 100_000_000_000_000_000 {
                mantissa = mantissa * 10 + digit;
                exponent -= i32::from(fraction);
            } else if digit != 0 {
                return None;
            } else {
                exponent += i32::from(!fraction);
            }
        } else if unit == b'.' && !fraction {
            fraction = true;
        } else {
            break;
        }
        at += 1;
        unit = text.before(at, limit)?;
    }
    if !found {
        return Some((0.0, start));
    }
    if unit | 0x20 == b'e' || (fortran && unit | 0x20 == b'd') {
        let mut digits = at + 1;
        unit = text.before(digits, limit)?;
        let minus = unit == b'-';
        if is_sign(unit) {
            digits += 1;
            unit = text.before(digits, limit)?;
        }
        let mut power = 0;
        while unit.is_ascii_digit() {
            power = (power * 10 + i32::from(unit - b'0')).min(10_000);
            digits += 1;
            at = digits;
            unit = text.before(digits, limit)?;
        }
        exponent += if minus { -power } else { power };
    }
    while mantissa > EXACT && exponent < 0 && mantissa % 10 == 0 {
        mantissa /= 10;
        exponent += 1;
    }
    let mut value = mantissa as f64;
    if mantissa != 0 {
        if mantissa > EXACT || exponent.unsigned_abs() > 22 {
            return None;
        }
        let mut power = 1.0;
        for _ in 0..exponent.unsigned_abs() {
            power *= 10.0;
        }
        value = if exponent < 0 { value / power } else { value * power };
    }
    Some((if negative { -value } else { value }, at))
}

/// atof, and strtod with its end pointer.
pub unsafe fn double(guest: Guest, with_end: bool) -> Option<u32> {
    let start = guest.arg(0)?;
    let end_pointer = if with_end { guest.arg(1)? } else { 0 };
    let mut text = Text::new(guest);
    let number = text.skip_space(start)?;
    let (value, end) = decimal(&mut text, number, u32::MAX, true)?;
    if end_pointer != 0 && !guest.span(end_pointer, 4, true) {
        return None;
    }
    guest.fpu.push(value)?;
    if end_pointer != 0 {
        put_u32(end_pointer, if end == number { start } else { end });
    }
    Some(0)
}

/// strtol and strtoul.
pub unsafe fn integer(guest: Guest, unsigned: bool) -> Option<u32> {
    let (start, end_pointer, base) = (guest.arg(0)?, guest.arg(1)?, guest.arg(2)?);
    if base == 1 || base > 36 {
        return None;
    }
    let mut text = Text::new(guest);
    let mut at = text.skip_space(start)?;
    let negative = text.at(at)? == b'-';
    if is_sign(text.at(at)?) {
        at += 1;
    }
    let zero = text.at(at)? == b'0';
    let hexadecimal = zero && text.at(at + 1)? | 0x20 == b'x';
    let radix = match base {
        0 if hexadecimal => 16,
        0 if zero => 8,
        0 => 10,
        _ => base,
    };
    if radix == 16 && hexadecimal {
        at += 2;
    }
    let limit = if unsigned { u32::MAX } else { i32::MAX as u32 + u32::from(negative) };
    let (first, mut value) = (at, 0u64);
    loop {
        let digit = digit_of(text.at(at)?);
        if digit >= radix {
            break;
        }
        value = value * u64::from(radix) + u64::from(digit);
        if value > u64::from(limit) {
            return None;
        }
        at += 1;
    }
    if end_pointer != 0 {
        if !guest.span(end_pointer, 4, true) {
            return None;
        }
        put_u32(end_pointer, if at == first { start } else { at });
    }
    let value = value as u32;
    Some(if negative { value.wrapping_neg() } else { value })
}

/// _itoa and _ltoa, where only base 10 knows a sign, and _ultoa.
pub unsafe fn integer_text(guest: Guest, unsigned: bool) -> Option<u32> {
    let (value, buffer, radix) = (guest.arg(0)?, guest.arg(1)?, guest.arg(2)?);
    if buffer == 0 || !(2..=36).contains(&radix) {
        return None;
    }
    let negative = !unsigned && radix == 10 && (value as i32) < 0;
    let mut rest = if negative { value.wrapping_neg() } else { value };
    let first = buffer.checked_add(u32::from(negative))?;
    let (mut end, mut more) = (first.checked_add(1)?, rest / radix);
    while more != 0 {
        end = end.checked_add(1)?;
        more /= radix;
    }
    if !guest.span(buffer, end.checked_add(1)? - buffer, true) {
        return None;
    }
    *(end as *mut u8) = 0;
    for at in (first..end).rev() {
        let digit = (rest % radix) as u8;
        *(at as *mut u8) = digit + if digit < 10 { b'0' } else { b'a' - 10 };
        rest /= radix;
    }
    if negative {
        *(buffer as *mut u8) = b'-';
    }
    Some(buffer)
}

/// Stores the low `size` bytes. A null target takes nothing, but its conversion counts.
unsafe fn store(guest: Guest, target: u32, value: u64, size: u32) -> Option<()> {
    if target == 0 {
        return Some(());
    }
    if !guest.span(target, size, true) {
        return None;
    }
    match size {
        1 => *(target as *mut u8) = value as u8,
        2 => write_unaligned(target as *mut u16, value as u16),
        4 => put_u32(target, value as u32),
        _ => write_unaligned(target as *mut u64, value),
    }
    Some(())
}

/// Copies the text from `from` to `to` and ends it if it is a string.
unsafe fn store_text(guest: Guest, target: u32, from: u32, to: u32, string: bool) -> Option<()> {
    if target == 0 {
        return Some(());
    }
    let length = to - from;
    if !guest.span(target, length + u32::from(string), true) {
        return None;
    }
    copy(from as *const u8, target as *mut u8, length as usize);
    if string {
        *((target + length) as *mut u8) = 0;
    }
    Some(())
}

/// The ASCII characters of a %[ conversion.
struct Set([u64; 2]);

impl Set {
    fn add(&mut self, unit: u8) {
        self.0[usize::from(unit >> 6 & 1)] |= 1 << (unit & 63);
    }

    fn has(&self, unit: u8) -> bool {
        self.0[usize::from(unit >> 6 & 1)] >> (unit & 63) & 1 != 0
    }

    /// Reads the set behind the bracket at `format` and moves behind its end.
    unsafe fn read(pattern: &mut Text, format: &mut u32) -> Option<(Self, bool)> {
        let mut set = Self([0; 2]);
        let negated = pattern.at(*format)? == b'^';
        *format += u32::from(negated);
        let first = *format;
        loop {
            let unit = pattern.at(*format)?;
            if unit == 0 {
                break;
            }
            if unit == b']' && *format != first {
                *format += 1;
                break;
            }
            let last = pattern.at(*format + 1)?;
            if unit == b'-' && *format != first && last != 0 && last != b']' {
                let before = pattern.at(*format - 1)?;
                if last >= 0x80 {
                    return None;
                }
                for unit in before.min(last)..=before.max(last) {
                    set.add(unit);
                }
                *format += 2;
                continue;
            }
            if unit >= 0x80 {
                return None;
            }
            set.add(unit);
            *format += 1;
        }
        Some((set, negated))
    }
}

pub unsafe fn scan(guest: Guest) -> Option<u32> {
    let (input, mut format) = (guest.arg(0)?, guest.arg(1)?);
    if input == 0 || format == 0 {
        return None;
    }
    let (mut text, mut pattern) = (Text::new(guest), Text::new(guest));
    let (mut at, mut argument, mut assigned) = (input, 2, 0);
    // The scan ends with the format or at a mismatch; `true` if there was no text left to match.
    let ended = loop {
        let directive = pattern.at(format)?;
        if directive == 0 {
            break false;
        }
        format += 1;
        if is_space(directive) {
            at = text.skip_space(at)?;
            continue;
        }
        if directive != b'%' {
            let unit = text.at(at)?;
            if unit >= 0x80 || directive >= 0x80 {
                return None;
            }
            if unit != directive {
                break unit == 0;
            }
            at += 1;
            continue;
        }

        let suppressed = pattern.at(format)? == b'*';
        format += u32::from(suppressed);
        let (digits, mut width) = (format, 0u32);
        while pattern.at(format)?.is_ascii_digit() {
            width = width * 10 + u32::from(pattern.at(format)? - b'0');
            if width > SCAN_LIMIT {
                return None;
            }
            format += 1;
        }
        let limited = format != digits;
        let room = if limited { width } else { u32::MAX };
        let (mut short, mut long, mut long_double) = (0, 0, false);
        loop {
            match pattern.at(format)? {
                b'h' => short += 1,
                b'l' => long += 1,
                b'L' => long_double = true,
                _ => break,
            }
            format += 1;
        }
        let size = match (long, short) {
            (2.., _) => 8,
            (_, 2..) => 1,
            (_, 1) => 2,
            _ => 4,
        };
        let conversion = pattern.at(format)?;
        if conversion == 0 {
            break false;
        }
        format += 1;

        if conversion == b'n' {
            if !suppressed {
                store(guest, guest.arg(argument)?, u64::from(at - input), size)?;
                argument += 1;
            }
            continue;
        }
        if !matches!(conversion, b'c' | b'[') {
            at = text.skip_space(at)?;
        }
        if conversion == b'%' {
            if text.at(at)? != b'%' {
                break text.at(at)? == 0;
            }
            at += 1;
            continue;
        }
        let target = if suppressed { 0 } else { guest.arg(argument)? };
        argument += u32::from(!suppressed);
        let limit = at.saturating_add(room);
        let mut end = at;
        match conversion {
            b'd' | b'i' | b'u' | b'x' | b'X' | b'o' | b'p' => {
                let negative = text.before(end, limit)? == b'-';
                if is_sign(text.before(end, limit)?) {
                    end += 1;
                }
                let mut radix = match conversion {
                    b'o' => 8,
                    b'x' | b'X' | b'p' => 16,
                    _ => 10,
                };
                if (radix == 16 || conversion == b'i') && text.at(end)? == b'0' {
                    if text.at(end + 1)? | 0x20 == b'x' && end + 2 <= limit && digit_of(text.at(end + 2)?) < 16 {
                        radix = 16;
                        end += 2;
                    } else if conversion == b'i' {
                        radix = 8;
                    }
                }
                let (first, mut value) = (end, 0u64);
                loop {
                    let digit = digit_of(text.before(end, limit)?);
                    if digit >= radix {
                        break;
                    }
                    value = value.wrapping_mul(u64::from(radix)).wrapping_add(u64::from(digit));
                    end += 1;
                }
                if end == first {
                    break text.at(at)? == 0;
                }
                store(guest, target, if negative { value.wrapping_neg() } else { value }, size)?;
            }
            b'f' | b'e' | b'g' | b'E' | b'G' => {
                let (value, behind) = decimal(&mut text, at, room, false)?;
                if behind == at {
                    break text.at(at)? == 0;
                }
                end = behind;
                if long > 0 || long_double {
                    store(guest, target, value.to_bits(), 8)?;
                } else {
                    store(guest, target, u64::from((value as f32).to_bits()), 4)?;
                }
            }
            b'c' if long == 0 && room != 0 => {
                let count = if limited { width } else { 1 };
                let mut short_of = false;
                while end - at < count && !short_of {
                    let unit = text.at(end)?;
                    if unit >= 0x80 {
                        return None;
                    }
                    short_of = unit == 0;
                    end += 1;
                }
                if short_of {
                    break true;
                }
                store_text(guest, target, at, end, false)?;
            }
            b's' | b'[' if long == 0 => {
                let set = if conversion == b's' { None } else { Some(Set::read(&mut pattern, &mut format)?) };
                loop {
                    let unit = text.before(end, limit)?;
                    if unit >= 0x80 {
                        return None;
                    }
                    let outside = match &set {
                        None => is_space(unit),
                        Some((set, negated)) => set.has(unit) == *negated,
                    };
                    if unit == 0 || outside {
                        break;
                    }
                    end += 1;
                }
                if end == at {
                    break text.at(at)? == 0;
                }
                store_text(guest, target, at, end, true)?;
            }
            _ => return None,
        }
        at = end;
        assigned += u32::from(!suppressed);
    };
    Some(if ended && assigned == 0 { u32::MAX } else { assigned })
}