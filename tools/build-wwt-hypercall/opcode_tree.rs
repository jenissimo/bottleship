//! The recursive AABB tree builder of OPCODE, for the copy that a program has linked in
//! (hle-lib/libs/opcode).
//!
//! AABBTreeNode::_BuildHierarchy with the box builder: every node gets the bounds of its boxes, is split
//! at the middle of the axis on which the centres vary most, and takes its children from the node pool.
//! The order of the additions, the places where a value is rounded to a float, and the order in which
//! nodes leave the pool are those of the original, so the tree is the same bit for bit.
//!
//! Everything is checked before the first write. On a refusal the program's own code runs.

use core::ptr::{read_unaligned, write_unaligned};

use super::{byte, put_u32, u32_at, Guest};

// AABBTreeNode.
const BOUNDS: u32 = 0;
const CHILDREN: u32 = 24;
const PARENT: u32 = 28;
const PRIMITIVES: u32 = 32;
const COUNT: u32 = 36;
const NODE_BYTES: u32 = 40;

// AABBTreeOfAABBsBuilder.
const LIMIT: u32 = 4;
const RULES: u32 = 8;
const SPLIT_PLANE_AXIS: u32 = 16;
const MARGIN: u32 = 20;
const POOL: u32 = 28;
const TOTAL: u32 = 60;
const NODES: u32 = 64;
const INVALID_SPLITS: u32 = 68;
const BOXES: u32 = 72;
const BUILDER_BYTES: u32 = 76;
const SPLIT_SPLATTER_POINTS: u32 = 2;

const BOX_BYTES: u32 = 24;
const MAX_BOXES: u32 = 8192;

/// All exceptions masked, 53 bits, round to nearest: then the x87 operations on these numbers are
/// those of f64.
const CONTROL: u32 = 0x023f;
const CONTROL_MASK: u32 = 0x0f3f;

/// The descriptor's table: the counter of nodes, the constant 0.5, and the builder's virtual functions
/// from the second one on.
const SITE_COUNTER: u32 = 0;
const SITE_HALF: u32 = 4;
const SITE_METHODS: u32 = 8;
const METHODS: u32 = 5;

#[inline(always)]
unsafe fn f32_at(address: u32) -> f32 {
    read_unaligned(address as *const f32)
}

fn apart(a: (u32, u32), b: (u32, u32)) -> bool {
    a.0 + a.1 <= b.0 || b.0 + b.1 <= a.0
}

/// Zero, or far enough from the ends of the range that no result here is rounded there.
fn ordinary(bits: u32) -> bool {
    let magnitude = bits & 0x7fff_ffff;
    magnitude == 0 || (0x3000_0000..=0x5000_0000).contains(&magnitude)
}

#[inline(always)]
unsafe fn middle(bounds: u32, axis: u32) -> f64 {
    (f32_at(bounds + 4 * axis) as f64 + f32_at(bounds + 12 + 4 * axis) as f64) * 0.5
}

/// Sets the bounds of the node, and moves the boxes above its middle to the front of the list.
unsafe fn split(node: u32, boxes: u32, list: u32, count: u32) -> u32 {
    let of = |i: u32| unsafe { boxes + BOX_BYTES * u32_at(list + 4 * i) };
    let (mut lower, mut upper) = ([0f32; 3], [0f32; 3]);
    for k in 0..3 {
        lower[k] = f32_at(of(0) + 4 * k as u32);
        upper[k] = f32_at(of(0) + 12 + 4 * k as u32);
    }
    let mut sums = [0f32; 3];
    for i in 0..count {
        let at = of(i);
        for k in 0..3 {
            let (low, high) = (f32_at(at + 4 * k as u32), f32_at(at + 12 + 4 * k as u32));
            if low <= lower[k] {
                lower[k] = low;
            }
            if high >= upper[k] {
                upper[k] = high;
            }
            sums[k] = (sums[k] as f64 + middle(at, k as u32) as f32 as f64) as f32;
        }
    }
    for k in 0..3 {
        write_unaligned((node + BOUNDS + 4 * k as u32) as *mut f32, lower[k]);
        write_unaligned((node + BOUNDS + 12 + 4 * k as u32) as *mut f32, upper[k]);
    }

    let share = 1.0 / count as f64;
    let means = sums.map(|sum| (sum as f64 * share) as f32 as f64);
    let mut squares = [0f64; 3];
    for i in 0..count {
        let at = of(i);
        for k in 0..3 {
            let distance = middle(at, k as u32) as f32 as f64 - means[k];
            squares[k] = squares[k] as f32 as f64 + distance * distance;
        }
    }
    let share = 1.0 / (count - 1) as f64;
    let [x, y, z] = squares.map(|sum| sum * share);
    let mut axis = (y > x) as u32;
    if z > (if axis == 1 { y } else { x }) as f32 as f64 {
        axis = 2;
    }

    let plane = middle(node + BOUNDS, axis) as f32 as f64;
    let mut above = 0;
    for i in 0..count {
        let index = u32_at(list + 4 * i);
        if middle(boxes + BOX_BYTES * index, axis) > plane {
            put_u32(list + 4 * i, u32_at(list + 4 * above));
            put_u32(list + 4 * above, index);
            above += 1;
        }
    }
    above
}

/// Without recursion: a node finds its sibling and its parent through the pool.
unsafe fn build(root: u32, builder: u32, boxes: u32) {
    let pool = u32_at(builder + POOL);
    let mut node = root;
    loop {
        let (list, count) = (u32_at(node + PRIMITIVES), u32_at(node + COUNT));
        put_u32(builder + TOTAL, u32_at(builder + TOTAL).wrapping_add(count));
        if count > 1 {
            let mut above = split(node, boxes, list, count);
            if above == 0 || above == count {
                above = count / 2;
                put_u32(builder + INVALID_SPLITS, u32_at(builder + INVALID_SPLITS).wrapping_add(1));
            }
            let used = u32_at(builder + NODES);
            put_u32(builder + NODES, used + 2);
            let first = pool + NODE_BYTES * used;
            put_u32(node + CHILDREN, first | 1);
            for (child, list, count) in [(first, list, above), (first + NODE_BYTES, list + 4 * above, count - above)] {
                put_u32(child + PRIMITIVES, list);
                put_u32(child + COUNT, count);
                put_u32(child + PARENT, node);
            }
            node = first;
            continue;
        }
        let bounds = boxes + BOX_BYTES * u32_at(list);
        for offset in (0..BOX_BYTES).step_by(4) {
            put_u32(node + BOUNDS + offset, u32_at(bounds + offset));
        }
        loop {
            if node == root {
                return;
            }
            let parent = u32_at(node + PARENT);
            let first = u32_at(parent + CHILDREN) & !1;
            if node == first {
                node = first + NODE_BYTES;
                break;
            }
            node = parent;
        }
    }
}

/// The arguments are the node, the builder, the x87 control word and the descriptor's table.
pub unsafe fn run(guest: Guest) -> Option<u32> {
    let (node, builder, control, sites) = (guest.arg(0)?, guest.arg(1)?, guest.arg(2)?, guest.arg(3)?);
    if control & CONTROL_MASK != CONTROL
        || byte(guest.fpu.tags) != guest.fpu.empty
        || !guest.span(sites, SITE_METHODS + 4 * METHODS, false)
        || !guest.span(node, NODE_BYTES, true)
        || !guest.span(builder, BUILDER_BYTES, true)
    {
        return None;
    }
    let count = u32_at(node + COUNT);
    if !(2..=MAX_BOXES).contains(&count)
        || u32_at(builder + LIMIT) != 1
        || u32_at(builder + RULES) & 3 != SPLIT_SPLATTER_POINTS
        || u32_at(builder + SPLIT_PLANE_AXIS) != u32::MAX
        || u32_at(builder + MARGIN) != 0
    {
        return None;
    }
    let (counter, half) = (u32_at(sites + SITE_COUNTER), u32_at(sites + SITE_HALF));
    let methods = u32_at(builder).checked_add(4)?;
    if !guest.span(half, 4, false)
        || f32_at(half) != 0.5
        || !guest.span(methods, 4 * METHODS, false)
        || (0..METHODS).any(|i| u32_at(methods + 4 * i) != u32_at(sites + SITE_METHODS + 4 * i))
    {
        return None;
    }

    let (pool, boxes, list) = (u32_at(builder + POOL), u32_at(builder + BOXES), u32_at(node + PRIMITIVES));
    let children = 2 * (count - 1);
    if pool == 0 || pool & 1 != 0 {
        return None;
    }
    let free = u32_at(builder + NODES).checked_mul(NODE_BYTES)?.checked_add(pool)?;
    let written = [
        (node, NODE_BYTES),
        (builder, BUILDER_BYTES),
        (counter, 4),
        (list, 4 * count),
        (free, NODE_BYTES * children),
    ];
    for (i, &range) in written.iter().enumerate() {
        if !guest.span(range.0, range.1, true)
            || !apart(range, (half, 4))
            || !apart(range, (methods, 4 * METHODS))
            || !apart(range, (sites, SITE_METHODS + 4 * METHODS))
            || written[..i].iter().any(|&other| !apart(range, other))
        {
            return None;
        }
    }
    // A node that is no longer empty would keep a part of what it held.
    if (0..children).any(|i| u32_at(free + NODE_BYTES * i + CHILDREN) & !1 != 0) {
        return None;
    }

    let (mut first, mut last) = (u32::MAX, 0);
    for i in 0..count {
        let index = u32_at(list + 4 * i);
        first = first.min(index);
        last = last.max(index);
    }
    let start = first.checked_mul(BOX_BYTES)?.checked_add(boxes)?;
    let end = last.checked_add(1)?.checked_mul(BOX_BYTES)?.checked_add(boxes)?;
    let source = (start, end.checked_sub(start)?);
    if !guest.span(source.0, source.1, false) || written.iter().any(|&range| !apart(range, source)) {
        return None;
    }
    for i in 0..count {
        let bounds = boxes + BOX_BYTES * u32_at(list + 4 * i);
        if (0..6).any(|k| !ordinary(u32_at(bounds + 4 * k))) {
            return None;
        }
    }

    put_u32(counter, u32_at(counter).wrapping_add(children + 1));
    build(node, builder, boxes);
    Some(1)
}
