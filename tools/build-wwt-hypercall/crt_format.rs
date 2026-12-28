//! printf into a buffer of the guest: sprintf, _snprintf, their checked forms and _scprintf.
//! crt-format.ts gives the same answers and takes what is declined here: an error that sets errno, a byte
//! that needs the code page, wide text, a number whose digits need more than 128 bits, a rare conversion.
//! The text is stored when it is complete, because a program may print a buffer into itself.

use core::mem::MaybeUninit;

use super::crt_numbers::Text;
use super::*;

/// A longer text is declined.
const ROOM: usize = 2048;

struct Output {
    units: [MaybeUninit<u8>; ROOM],
    length: usize,
}

#[derive(Clone, Copy)]
struct Spec {
    left: bool,
    zero: bool,
    plus: bool,
    space: bool,
    alternate: bool,
    width: u32,
    precision: Option<u32>,
}

impl Output {
    fn new() -> Self {
        Self { units: [const { MaybeUninit::uninit() }; ROOM], length: 0 }
    }

    fn push(&mut self, unit: u8) -> Option<()> {
        self.units.get_mut(self.length)?.write(unit);
        self.length += 1;
        Some(())
    }

    fn fill(&mut self, unit: u8, count: u32) -> Option<()> {
        for _ in 0..count {
            self.push(unit)?;
        }
        Some(())
    }

    /// `length` units of `body`, brought to the width. Zeros go behind the prefix, whose unused units are 0.
    fn pad(&mut self, spec: &Spec, prefix: [u8; 2], length: u32, body: impl FnOnce(&mut Self) -> Option<()>) -> Option<()> {
        let signs = u32::from(prefix[0] != 0) + u32::from(prefix[1] != 0);
        let room = spec.width.saturating_sub(length.saturating_add(signs));
        if !spec.left && !spec.zero {
            self.fill(b' ', room)?;
        }
        for unit in prefix {
            if unit != 0 {
                self.push(unit)?;
            }
        }
        if !spec.left && spec.zero {
            self.fill(b'0', room)?;
        }
        body(self)?;
        if spec.left {
            self.fill(b' ', room)?;
        }
        Some(())
    }

    unsafe fn store(&self, guest: Guest, target: u32, length: u32, terminated: bool) -> Option<()> {
        if target == 0 || !guest.span(target, length + u32::from(terminated), true) {
            return None;
        }
        copy(self.units.as_ptr().cast::<u8>(), target as *mut u8, length as usize);
        if terminated {
            *((target + length) as *mut u8) = 0;
        }
        Some(())
    }

    fn string(&mut self, spec: &Spec, start: u32, length: u32) -> Option<()> {
        self.pad(spec, [0; 2], length, |out| {
            for at in start..start + length {
                // The caller has checked the bytes.
                let unit = unsafe { byte(at) };
                if unit >= 0x80 {
                    return None;
                }
                out.push(unit)?;
            }
            Some(())
        })
    }

    fn integer(&mut self, spec: &Spec, mut value: u64, sign: u8, conversion: u8) -> Option<()> {
        // Bits of a digit, 0 for base 10.
        let bits = match conversion {
            b'o' => 3,
            b'x' | b'X' => 4,
            _ => 0,
        };
        let ten = if conversion == b'X' { b'A' - 10 } else { b'a' - 10 };
        let mut prefix = [sign, 0];
        if spec.alternate && bits == 4 && value != 0 {
            prefix = [b'0', conversion];
        }
        let mut digits = [0u8; 22];
        let mut first = digits.len();
        while value != 0 || (first == digits.len() && spec.precision != Some(0)) {
            let (digit, rest) = if bits == 0 { (value % 10, value / 10) } else { (value & ((1 << bits) - 1), value >> bits) };
            let digit = digit as u8;
            value = rest;
            first -= 1;
            *digits.get_mut(first)? = digit + if digit < 10 { b'0' } else { ten };
        }
        let count = (digits.len() - first) as u32;
        let mut zeros = spec.precision.unwrap_or(0).saturating_sub(count);
        if spec.alternate && bits == 3 && zeros == 0 && digits.get(first) != Some(&b'0') {
            zeros = 1;
        }
        let spec = Spec { zero: spec.zero && spec.precision.is_none(), ..*spec };
        self.pad(&spec, prefix, zeros + count, |out| {
            out.fill(b'0', zeros)?;
            digits.iter().skip(first).try_for_each(|&digit| out.push(digit))
        })
    }

    fn float(&mut self, spec: &Spec, bits: u64, conversion: u8) -> Option<()> {
        let mut digits = Digits::new(bits)?;
        let precision = spec.precision.unwrap_or(6) as i32;
        if !(0..=ROOM as i32).contains(&precision) {
            return None;
        }
        let sign = [spec.sign(bits >> 63 != 0), 0];
        let kind = conversion | 0x20;
        if kind == b'f' {
            digits.round(digits.point + precision)?;
            return self.fixed(spec, sign, &digits, precision);
        }
        let exponent = conversion & 0x20 | b'E';
        if kind == b'e' {
            digits.round(precision + 1)?;
            return self.scientific(spec, sign, &digits, precision, exponent);
        }
        // g: `count` significant digits, with an exponent if the number is too small or too large for them.
        let count = precision.max(1);
        digits.round(count)?;
        let kept = if spec.alternate { count } else { digits.significant(count) };
        if digits.point < -3 || digits.point > count {
            return self.scientific(spec, sign, &digits, (kept - 1).max(0), exponent);
        }
        let fraction = if kept == 0 { 0 } else { (kept - digits.point).max(0) };
        self.fixed(spec, sign, &digits, fraction)
    }

    fn fixed(&mut self, spec: &Spec, sign: [u8; 2], digits: &Digits, fraction: i32) -> Option<()> {
        let point = fraction != 0 || spec.alternate;
        let length = digits.point.max(1) + i32::from(point) + fraction;
        self.pad(spec, sign, length as u32, |out| {
            if digits.point <= 0 {
                out.push(b'0')?;
            }
            for i in 0..digits.point {
                out.push(digits.at(i))?;
            }
            if point {
                out.push(b'.')?;
            }
            for i in 0..fraction {
                out.push(digits.at(digits.point + i))?;
            }
            Some(())
        })
    }

    fn scientific(&mut self, spec: &Spec, sign: [u8; 2], digits: &Digits, fraction: i32, letter: u8) -> Option<()> {
        let point = fraction != 0 || spec.alternate;
        let exponent = if digits.zero { 0 } else { digits.point - 1 };
        let length = 1 + i32::from(point) + fraction + 5;
        self.pad(spec, sign, length as u32, |out| {
            out.push(digits.at(0))?;
            if point {
                out.push(b'.')?;
            }
            for i in 1..=fraction {
                out.push(digits.at(i))?;
            }
            out.push(letter)?;
            out.push(if exponent < 0 { b'-' } else { b'+' })?;
            let power = exponent.unsigned_abs();
            out.push(b'0' + (power / 100) as u8)?;
            out.push(b'0' + (power / 10 % 10) as u8)?;
            out.push(b'0' + (power % 10) as u8)
        })
    }
}

impl Spec {
    fn sign(&self, negative: bool) -> u8 {
        if negative {
            b'-'
        } else if self.plus {
            b'+'
        } else if self.space {
            b' '
        } else {
            0
        }
    }
}

const DIGITS: i32 = 17;

/// The CRT rounds a double to 17 digits first and rounds that text once more. The value is
/// 0.digits × 10^point. A carry out of the first digit goes to the unit in front of it.
struct Digits {
    units: [u8; DIGITS as usize + 1],
    first: i32,
    length: i32,
    point: i32,
    zero: bool,
}

impl Digits {
    fn new(bits: u64) -> Option<Self> {
        let biased = (bits >> 52) as i32 & 0x7ff;
        if biased == 0x7ff {
            return None;
        }
        let mantissa = bits & ((1 << 52) - 1) | u64::from(biased != 0) << 52;
        let mut digits = Self { units: [b'0'; DIGITS as usize + 1], first: 1, length: DIGITS, point: 0, zero: mantissa == 0 };
        if mantissa != 0 {
            let (mut number, point) = leading_digits(mantissa, biased.max(1) - 1075)?;
            digits.point = point;
            for unit in digits.units.iter_mut().skip(1).rev() {
                *unit = b'0' + (number % 10) as u8;
                number /= 10;
            }
        }
        Some(digits)
    }

    fn at(&self, index: i32) -> u8 {
        if index < 0 || index >= self.length {
            return b'0';
        }
        self.units.get((self.first + index) as usize).copied().unwrap_or(b'0')
    }

    /// Keeps `count` digits. A negative count keeps none and rounds nothing.
    fn round(&mut self, count: i32) -> Option<()> {
        let up = count >= 0 && self.at(count) >= b'5';
        self.length = count.max(0);
        if !up {
            return Some(());
        }
        let mut last = self.length as usize;
        while *self.units.get(last)? == b'9' {
            *self.units.get_mut(last)? = b'0';
            last -= 1;
        }
        *self.units.get_mut(last)? += 1;
        if last == 0 {
            self.first = 0;
            self.length += 1;
            self.point += 1;
        }
        Some(())
    }

    /// How many of the first `count` digits are left without the zeros at their end.
    fn significant(&self, count: i32) -> i32 {
        let mut kept = count.min(DIGITS + 1);
        while kept > 0 && self.at(kept - 1) == b'0' {
            kept -= 1;
        }
        kept
    }
}

fn power_of_ten(exponent: u32) -> u128 {
    let mut power = 1u64;
    for _ in 0..exponent.min(19) {
        power *= 10;
    }
    let mut rest = 1u64;
    for _ in 19..exponent {
        rest *= 10;
    }
    u128::from(power) * u128::from(rest)
}

/// `mantissa` × 2^`exponent` as an integer of 17 digits, where a tie goes up, and the place of the point.
fn leading_digits(mantissa: u64, exponent: i32) -> Option<(u64, i32)> {
    let zeros = mantissa.trailing_zeros();
    let (mantissa, exponent) = (mantissa >> zeros, exponent + zeros as i32);
    // Exact for the powers of two of a double, so the number has this decimal exponent or the one below.
    let mut decimal = (((63 - mantissa.leading_zeros() as i32 + exponent) * 78913) >> 18) + 1;
    let limit = 100_000_000_000_000_000;
    loop {
        let scale = DIGITS - 1 - decimal;
        if !(-23..=38).contains(&scale) {
            return None;
        }
        let power = power_of_ten(scale.unsigned_abs());
        let (whole, up) = if scale < 0 {
            // Up to 2^128.
            let number = u128::from(mantissa).checked_mul(1u128.checked_shl(exponent as u32)?)?;
            let whole = number.checked_div(power)?;
            (whole, (number - whole * power) * 2 >= power)
        } else {
            let number = u128::from(mantissa).checked_mul(power)?;
            if exponent >= 0 {
                (number << exponent, false)
            } else {
                let shift = exponent.unsigned_abs();
                (number.checked_shr(shift)?, number >> (shift - 1) & 1 != 0)
            }
        };
        if whole < u128::from(limit / 10) {
            decimal -= 1;
            continue;
        }
        let number = whole as u64 + u64::from(up);
        return Some(if number == limit { (limit / 10, decimal + 2) } else { (number, decimal + 1) });
    }
}

struct Values {
    guest: Guest,
    next: u32,
}

impl Values {
    unsafe fn word(&mut self) -> Option<u32> {
        let word = self.guest.read32(self.next)?;
        self.next += 4;
        Some(word)
    }

    unsafe fn long(&mut self) -> Option<u64> {
        let low = self.word()?;
        Some(u64::from(low) | u64::from(self.word()?) << 32)
    }
}

unsafe fn number(pattern: &mut Text, at: &mut u32) -> Option<u32> {
    let mut value = 0;
    loop {
        let unit = pattern.at(*at)?;
        if !unit.is_ascii_digit() {
            return Some(value);
        }
        value = value * 10 + u32::from(unit - b'0');
        if value > ROOM as u32 {
            return None;
        }
        *at += 1;
    }
}

unsafe fn conversion(out: &mut Output, pattern: &mut Text, at: &mut u32, values: &mut Values) -> Option<()> {
    let mut spec =
        Spec { left: false, zero: false, plus: false, space: false, alternate: false, width: 0, precision: None };
    loop {
        match pattern.at(*at)? {
            b'-' => spec.left = true,
            b'0' => spec.zero = true,
            b'+' => spec.plus = true,
            b' ' => spec.space = true,
            b'#' => spec.alternate = true,
            _ => break,
        }
        *at += 1;
    }
    if pattern.at(*at)? == b'*' {
        *at += 1;
        let width = values.word()? as i32;
        spec.left |= width < 0;
        spec.width = width.unsigned_abs();
    } else {
        spec.width = number(pattern, at)?;
    }
    if pattern.at(*at)? == b'.' {
        *at += 1;
        if pattern.at(*at)? == b'*' {
            *at += 1;
            let precision = values.word()?;
            spec.precision = (precision as i32 >= 0).then_some(precision);
        } else {
            spec.precision = Some(number(pattern, at)?);
        }
    }
    // One length modifier: more of them are an error for the checked functions.
    let (mut short, mut long, mut double) = (false, false, false);
    match pattern.at(*at)? {
        b'h' => short = true,
        b'l' if pattern.at(*at + 1)? == b'l' => {
            double = true;
            *at += 1;
        }
        b'l' => long = true,
        b'L' => {}
        b'I' => {
            double = match (pattern.at(*at + 1)?, pattern.at(*at + 2)?) {
                (b'6', b'4') => true,
                (b'3', b'2') => false,
                _ => return None,
            };
            *at += 2;
        }
        _ => *at -= 1,
    }
    *at += 1;
    let conversion = pattern.at(*at)?;
    *at += 1;
    match conversion {
        b's' if !long => {
            let start = values.word()?;
            let limit = spec.precision.unwrap_or(u32::MAX).min(ROOM as u32 + 1);
            let length = values.guest.length_up_to(start, 1, limit)?;
            (start != 0).then_some(())?;
            out.string(&spec, start, length)
        }
        b'c' if !long => {
            let unit = values.word()? as u8;
            (unit < 0x80).then_some(())?;
            out.pad(&spec, [0; 2], 1, |out| out.push(unit))
        }
        b'd' | b'i' => {
            let value = if double {
                values.long()? as i64
            } else if short {
                i64::from(values.word()? as i16)
            } else {
                i64::from(values.word()? as i32)
            };
            out.integer(&spec, value.unsigned_abs(), spec.sign(value < 0), conversion)
        }
        b'u' | b'x' | b'X' | b'o' => {
            let value = if double {
                values.long()?
            } else if short {
                u64::from(values.word()? as u16)
            } else {
                u64::from(values.word()?)
            };
            out.integer(&spec, value, 0, conversion)
        }
        b'p' => out.integer(&Spec { precision: Some(8), ..spec }, u64::from(values.word()?), 0, b'X'),
        b'f' | b'e' | b'E' | b'g' | b'G' => out.float(&spec, values.long()?, conversion),
        _ => None,
    }
}

/// Prints by the pattern in argument `index`. Its values come next: they, or with `listed` their address.
unsafe fn format(guest: Guest, out: &mut Output, index: u32, listed: bool) -> Option<u32> {
    let mut at = guest.arg(index)?;
    let next = if listed { guest.arg(index + 1)? } else { u32_at(guest.regs + 16) + 4 * (index + 2) };
    let (mut pattern, mut values) = (Text::new(guest), Values { guest, next });
    loop {
        let unit = pattern.at(at)?;
        at += 1;
        if unit == 0 {
            return Some(out.length as u32);
        }
        if unit == b'%' {
            if pattern.at(at)? != b'%' {
                conversion(out, &mut pattern, &mut at, &mut values)?;
                continue;
            }
            at += 1;
        } else if unit >= 0x80 {
            return None;
        }
        out.push(unit)?;
    }
}

/// sprintf(buffer, format, ...)
pub unsafe fn unbounded(guest: Guest, listed: bool) -> Option<u32> {
    let mut out = Output::new();
    let length = format(guest, &mut out, 1, listed)?;
    out.store(guest, guest.arg(0)?, length, true)?;
    Some(length)
}

/// _snprintf(buffer, count, format, ...): ends the text only where it has room, and measures without a buffer.
pub unsafe fn counted(guest: Guest, listed: bool) -> Option<u32> {
    let mut out = Output::new();
    let (target, count) = (guest.arg(0)?, guest.arg(1)?);
    let length = format(guest, &mut out, 2, listed)?;
    if target != 0 || count != 0 {
        out.store(guest, target, length.min(count), length < count)?;
        if length > count {
            return Some(u32::MAX);
        }
    }
    Some(length)
}

/// sprintf_s(buffer, size, format, ...). The host answers a text that does not fit.
pub unsafe fn checked(guest: Guest, listed: bool) -> Option<u32> {
    let mut out = Output::new();
    let length = format(guest, &mut out, 2, listed)?;
    if length >= guest.arg(1)? {
        return None;
    }
    out.store(guest, guest.arg(0)?, length, true)?;
    Some(length)
}

/// _snprintf_s(buffer, size, count, format, ...): `count` cuts the text off, _TRUNCATE at the size.
pub unsafe fn checked_counted(guest: Guest, listed: bool) -> Option<u32> {
    let mut out = Output::new();
    let (target, size, count) = (guest.arg(0)?, guest.arg(1)?, guest.arg(2)?);
    let length = format(guest, &mut out, 3, listed)?;
    let limit = if count < size { count } else { size.checked_sub(1)? };
    if length > limit && count >= size && count != u32::MAX {
        return None;
    }
    out.store(guest, target, length.min(limit), true)?;
    Some(if length > limit { u32::MAX } else { length })
}

/// _scprintf(format, ...)
pub unsafe fn measured(guest: Guest, listed: bool) -> Option<u32> {
    format(guest, &mut Output::new(), 0, listed)
}
