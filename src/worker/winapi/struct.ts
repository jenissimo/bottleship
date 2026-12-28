export type PointerSize = 4 | 8;

const BYTES = { u8: 1, u16: 2, u32: 4, i32: 4, f32: 4, u64: 8, f64: 8 } as const;
type Field = keyof typeof BYTES | "ptr";

/** Where each field of a structure starts, and the size of the whole. */
export type Layout<Name extends string = string> = Readonly<Record<Name | "size", number>>;

function layout<Name extends string>(fields: Readonly<Record<Name, Field>>, pointerSize: PointerSize): Layout<Name> {
    const at: Record<string, number> = {};
    let end = 0, alignment = 1;
    for (const [name, type] of Object.entries<Field>(fields)) {
        const bytes = type === "ptr" ? pointerSize : BYTES[type];
        end = Math.ceil(end / bytes) * bytes;
        alignment = Math.max(alignment, bytes);
        at[name] = end;
        end += bytes;
    }
    at.size = Math.ceil(end / alignment) * alignment;
    return at as Layout<Name>;
}

/**
 * A structure as the Windows headers declare it, laid out for either pointer size. "ptr" stands for
 * everything that grows with it: pointers, handles, SIZE_T, WPARAM and LPARAM.
 */
export function struct<const Fields extends Readonly<Record<string, Field>>>(
    fields: Fields,
): Readonly<Record<PointerSize, Layout<keyof Fields & string>>> {
    return { 4: layout(fields, 4), 8: layout(fields, 8) };
}
