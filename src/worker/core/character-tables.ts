/**
 * What Windows knows about the 65536 UTF-16 units: upper and lower case, and the type words of
 * GetStringTypeW. The tables hold the answers of Windows (measured through its API) and not those
 * of the browser, whose Unicode is newer: Windows has no other case for `µ`, `ß` or `ı`.
 */

/** Lower-case letters: first, last, step, distance to the capital. The way back is the same. */
const CASE_RUNS = [
    0x61, 0x7a, 1, -32, 0xe0, 0xf6, 1, -32, 0xf8, 0xfe, 1, -32, 0xff, 0xff, 1, 121, 0x101, 0x12f, 2, -1, 0x133, 0x137, 2, -1,
    0x13a, 0x148, 2, -1, 0x14b, 0x177, 2, -1, 0x17a, 0x17e, 2, -1, 0x180, 0x180, 1, 195, 0x183, 0x185, 2, -1, 0x188, 0x188, 1, -1,
    0x18c, 0x18c, 1, -1, 0x192, 0x192, 1, -1, 0x195, 0x195, 1, 97, 0x199, 0x199, 1, -1, 0x19a, 0x19a, 1, 163, 0x19e, 0x19e, 1, 130,
    0x1a1, 0x1a5, 2, -1, 0x1a8, 0x1a8, 1, -1, 0x1ad, 0x1ad, 1, -1, 0x1b0, 0x1b0, 1, -1, 0x1b4, 0x1b6, 2, -1, 0x1b9, 0x1b9, 1, -1,
    0x1bd, 0x1bd, 1, -1, 0x1bf, 0x1bf, 1, 56, 0x1c6, 0x1c6, 1, -2, 0x1c9, 0x1c9, 1, -2, 0x1cc, 0x1cc, 1, -2, 0x1ce, 0x1dc, 2, -1,
    0x1dd, 0x1dd, 1, -79, 0x1df, 0x1ef, 2, -1, 0x1f3, 0x1f3, 1, -2, 0x1f5, 0x1f5, 1, -1, 0x1f9, 0x21f, 2, -1, 0x223, 0x233, 2, -1,
    0x23c, 0x23c, 1, -1, 0x242, 0x242, 1, -1, 0x247, 0x24f, 2, -1, 0x250, 0x250, 1, 10783, 0x251, 0x251, 1, 10780,
    0x253, 0x253, 1, -210, 0x254, 0x254, 1, -206, 0x256, 0x257, 1, -205, 0x259, 0x259, 1, -202, 0x25b, 0x25b, 1, -203,
    0x260, 0x260, 1, -205, 0x263, 0x263, 1, -207, 0x268, 0x268, 1, -209, 0x269, 0x269, 1, -211, 0x26b, 0x26b, 1, 10743,
    0x26f, 0x26f, 1, -211, 0x271, 0x271, 1, 10749, 0x272, 0x272, 1, -213, 0x275, 0x275, 1, -214, 0x27d, 0x27d, 1, 10727,
    0x280, 0x280, 1, -218, 0x283, 0x283, 1, -218, 0x288, 0x288, 1, -218, 0x289, 0x289, 1, -69, 0x28a, 0x28b, 1, -217,
    0x28c, 0x28c, 1, -71, 0x292, 0x292, 1, -219, 0x371, 0x373, 2, -1, 0x377, 0x377, 1, -1, 0x37b, 0x37d, 1, 130, 0x3ac, 0x3ac, 1, -38,
    0x3ad, 0x3af, 1, -37, 0x3b1, 0x3c1, 1, -32, 0x3c3, 0x3cb, 1, -32, 0x3cc, 0x3cc, 1, -64, 0x3cd, 0x3ce, 1, -63, 0x3d7, 0x3d7, 1, -8,
    0x3d9, 0x3ef, 2, -1, 0x3f2, 0x3f2, 1, 7, 0x3f8, 0x3f8, 1, -1, 0x3fb, 0x3fb, 1, -1, 0x430, 0x44f, 1, -32, 0x450, 0x45f, 1, -80,
    0x461, 0x481, 2, -1, 0x48b, 0x4bf, 2, -1, 0x4c2, 0x4ce, 2, -1, 0x4cf, 0x4cf, 1, -15, 0x4d1, 0x523, 2, -1, 0x561, 0x586, 1, -48,
    0x1d79, 0x1d79, 1, 35332, 0x1d7d, 0x1d7d, 1, 3814, 0x1e01, 0x1e95, 2, -1, 0x1ea1, 0x1eff, 2, -1, 0x1f00, 0x1f07, 1, 8,
    0x1f10, 0x1f15, 1, 8, 0x1f20, 0x1f27, 1, 8, 0x1f30, 0x1f37, 1, 8, 0x1f40, 0x1f45, 1, 8, 0x1f51, 0x1f57, 2, 8,
    0x1f60, 0x1f67, 1, 8, 0x1f70, 0x1f71, 1, 74, 0x1f72, 0x1f75, 1, 86, 0x1f76, 0x1f77, 1, 100, 0x1f78, 0x1f79, 1, 128,
    0x1f7a, 0x1f7b, 1, 112, 0x1f7c, 0x1f7d, 1, 126, 0x1f80, 0x1f87, 1, 8, 0x1f90, 0x1f97, 1, 8, 0x1fa0, 0x1fa7, 1, 8,
    0x1fb0, 0x1fb1, 1, 8, 0x1fb3, 0x1fb3, 1, 9, 0x1fc3, 0x1fc3, 1, 9, 0x1fd0, 0x1fd1, 1, 8, 0x1fe0, 0x1fe1, 1, 8,
    0x1fe5, 0x1fe5, 1, 7, 0x1ff3, 0x1ff3, 1, 9, 0x214e, 0x214e, 1, -28, 0x2170, 0x217f, 1, -16, 0x2184, 0x2184, 1, -1,
    0x24d0, 0x24e9, 1, -26, 0x2c30, 0x2c5e, 1, -48, 0x2c61, 0x2c61, 1, -1, 0x2c65, 0x2c65, 1, -10795, 0x2c66, 0x2c66, 1, -10792,
    0x2c68, 0x2c6c, 2, -1, 0x2c73, 0x2c73, 1, -1, 0x2c76, 0x2c76, 1, -1, 0x2c81, 0x2ce3, 2, -1, 0x2d00, 0x2d25, 1, -7264,
    0xa641, 0xa65f, 2, -1, 0xa663, 0xa66d, 2, -1, 0xa681, 0xa697, 2, -1, 0xa723, 0xa72f, 2, -1, 0xa733, 0xa76f, 2, -1,
    0xa77a, 0xa77c, 2, -1, 0xa77f, 0xa787, 2, -1, 0xa78c, 0xa78c, 1, -1, 0xff41, 0xff5a, 1, -32,
];

interface PackedTypes {
    values: readonly number[];
    /** Base64 of the runs of equal types as little-endian base-128 numbers: index of the value + (length - 1) * number of values. */
    runs: string;
}

const TYPES: Readonly<Record<1 | 2 | 4, PackedTypes>> = {
    1: {
        values: [0x302, 0x301, 0x0, 0x300, 0x200, 0x210, 0x204, 0x220, 0x303, 0x208, 0x248, 0x312, 0x228, 0x284, 0x381, 0x382, 0x214, 0x268, 0x230, 0x260],
        runs:
            'pwERSNsCCp0CwQF9cv0CaXP8AkFrDPsDCqUBCxkSQSQFCy0QC1W5AwV5zAMFjAEBAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAA' +
            'EAAQABFAEAAQABAAEAAQABAAEAARQBAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAFQABAAEoFQABABUAKRQ9ABUAKSgVABUAAQABABUA' +
            'ARQBABUAKQABABUUAwEoPwEIAAEIAAEIAAEAAQABAAEAAQABAAEAARQBAAEAAQABAAEAAQABAAEAARQBCAABACkAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQ' +
            'ABAAEAAQABAAEAAQABAAEAAQABAAEAAQABeBUAFRQBAD0AAQABAAEAAdAKA4gEowEYe4gCF4gCU6QBA4QUAQABABgBABYDKAVSGAEFKQIBAhUAwQICoQGoBQEUKSgBAAEA' +
            'AQABAAEAAQABAAEAAQABAAEAAVABAAQBABUU6QesBwEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQCQAQEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAA' +
            'EAAQABAAEAAQABAAEAAQABAAEAAQABABUAAQABAAEAAQABAAEUAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEA' +
            'AQABAAEAAQABAAEAAQABAAEAAQABAAEA8gHlBRYDaQL4BQIZZvQGBQQFGAUYBQSOAYsEUisZygFDFiwZBBn0AQUWGQK3BoADAroBQRcEqw8FA3wHfBd8F7oBKxgDiQICBw' +
            'MExwSMBBbjDcwBA4YCugGDBaQBFwQtA+YoLKcIFgQDsAIWA0AqtwEYGboBBReOAVMCLAKPARYXFqcDAnsCAyo/FgQDfBYYFiwDjgEEPhcCKxgWugEXpAFmLAJnPhcWpwMC' +
            'ewIXAhcCFxYEAlQ+GBYsKgR6PwIDeroBGCsEygEsAqMBAisCpwMCewIXAlMWBAOQAQIsAiwWA5oCFxgWugECBJoCLAKPARYXFqcDAnsCFwJTFgQDfBYYFiyOARg+FwIrGB' +
            'a6AQQDrgIEAwJnKisCPyoXAgMCFyoXKisq3wE+VCosAkAWA2YEhgK6AcwBZiwCjwECKwK7AwK3AQJTKgN8AiwCQHoYAhdmFxgWugGOAZABFhgCjwECKwK7AwK3AQJTFgQD' +
            'fAIsAkB6GHoDAhcYFroBAhiaAhgCjwECKwK7AwKvAioDfAIsAkCiAQSOARcYFroBaCoEZxYYAtcCKs8DAqMBAgMWeyoEPmgCBAKQAdYCGAXeAfcIPgSbAgW6ARnSBRcCAx' +
            'YXAgMWA2Y/AnsCKwIDAgMWFwI/BBdoAhgDFlMCAwJoFroBFheWBQMsnQL0AboBsAJBGI8BAr8FPoADBRg/PpABAsAFApwCAhhVygbLBoADA7oBaWdAPywDLBd8K0DzAeAB' +
            'AwS6AT4Y5QW2AcsGBQMq9w1SvwpS1wxmowsCPxZ7AgMCPxajBgI/FoMFAj8WewIDAj8WmwIC4wgCPxarCj4YkQGAAyqvArgBZpMN3gHfYBmPAaIBCfcDGSrLCy0rmgLzAQ' +
            'I/LMoB1wIsGaIB1wIY3gHzAQIrAhjeAf8HG8gELQMtBAMEFroBZrgBZs0BLAkCugFmzw2OAaMGBAOSDbMEKuABPuABPgQqGboBxwQWU8oBtwZmxAJ7GGa6AT4Z8AS7A1QW' +
            'Ge4iVJsHxAJ7ProBfaAEKizHBLgBKhe6AeYKvwWAAypVugEqK7oBvwUZ7hPcBqcIpAMDlAXTBfwFugMYAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQ' +
            'ABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQAB' +
            'AAEAAQABAAEAAQABAAGgAQEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQ' +
            'ABAAEAAQABAAEAAQABAAGgAY0BZBZlFowBjQGMAY0BZBZlFowBAgECAQIBAgGMAY0BhAIWjAGUAYwBlAGMAZQBUAIUPQgEACwoAhQ9CCw8FhQ9AiyMAVEsFigCFD0IGALR' +
            'AVfRAx1XCYEDBPUBBOEBCVdSawQAFqQBGQD0ARkCU8oBqAP2A4QFmgIYAUABGAApFCkABAEsUWgBBAEEAQQ9BAA9AD8AGBQVVAE8QAAEKvQBqwUBAD965D8ZtB3OA/wF4g' +
            'PMAZIDyFkWtAQqQLIJQAJAFqAEAqwFAgQCQCoEAnwWfIkC3AQq0AMCiAICVBlAAgQqqAO5Aew+qQPcCUHwBBmcNCpUyhqZBwKYBwIBACkUAQABAAEAKQIAARQBeAMWAQAB' +
            'AAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABFG' +
            'iGAkEEGeQFtgGnCKIBA64CuwOiAXsCewJ7AnsCewJ7AnsCewLwBJ0HBAWaDPgDAuQN3gGoIfYD4AE+Ci0EK7kBGOEBBKMBaAVTGFMFGAKnDRZAKwX3DQU/UqMGKscOArAC' +
            'zwOOAcAF3gGvAtwEAsAF3gGcGwLwJ6eECLYB8Am/xhmeCfO1ASq8COII8yktrwK6ARf+AgEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAFgEAAQABAAEAAQABAA' +
            'NABY4BGAUEAQABAAEAAQABAAEAAQABAAEAAQABAAEAjhCYBQEAAQABAAEAAQABAAEoAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEA' +
            'AQABAAEAAQABAAEAAQADjAEBAAEAFQABAAEAAQABACwBAIYRewQrBD8EuwOkAf4C/wdBjgEY1wfEAqIBGboB5gW6AZ8EkAEZuwP0AcoBBe4YowaIAqIBKwSPARgWugEWQe' +
            '5Av9ENng7wpwqHLxaLCVK3EOYFeN4BUFIDBLcBBPMBAlMCAwIXAhcC3xCCBcs4Ga4C7wkWpwiOBt8BGBawArkBZnyiAa0FAokCBAUsAgUEGT5TAvsUFhMCLQRpBEHBARks' +
            'GXL9Ai0EBQRz/AIFBAUEfeMNKmcWZxZnFisqfAJ8tgEvGBY=',
    },
    2: {
        values: [0x1, 0x0, 0xb, 0x2, 0x5, 0x7, 0x4, 0x3, 0xa, 0x8, 0x9, 0x6],
        runs:
            'YQoJCggJnQEhCggOHDIGBQYRcwU+rAI+rAImPQmtAgUCKCYADgEOEBMCABoHADKIAgLoAgKAKg5IngEMngEwYgCCDCQODA0kAjEOAAIYAQAB5AEB2AcChA1KrA6RAbwDDU' +
            'gByAMBAAI9kgQDAgMOAw4DAlW7AjEzeScNDgMQAwUDkgEDDQ8B7wPmAQF3BBcbArMJSgNKD0oPc+cBDQMC3wK6Ag2jCHoDnQH7A2IPJgO9GA6IBQ0CJFYkAg0AJhlsDqgB' +
            'VTABAgwBVA0MDfwBAUgBABkkDQIkJg0MDQwCAFUAJQwBGA4NhAEQSD0OAAE8JQwN/AEBSAEMAQwBDA0CARgOJQ4NGhkCSSQBAElsDhgCeQ4AAWABGAH8AQFIAQwBMA0CJD' +
            'IBDgABDAINAKkBDA4NbAEEqQECDAFUDQwN/AEBSAEMATANAgwCACYNDA0MAlUCACUMARgODYQBtQECAAE8GRgBJBkMAQABDBkMGRgZhAElDAIMGRgBGAINAD0AnQGQAT4E' +
            'Aj0YAVQBGAGIAgFsATAZABokARoBJkkOAQw9DA4NbFVKAA0MAVQBGAGIAgFsATANAlQBGAEMDkkMSQABDA4NbAEOqQEMAVQBGAGIAgG0ARkkJgEYARgCYQBVDA4NtAEZSA' +
            '0MAcwBGZQCAWABAA1IGQIlGBoBAgFUzQEYhQG0BAIMSiUESFaQAbEDDAEADQwBAA0APSQBSAEYAQABAA0MASQCDD4BDgANMAEAAT4NbA0MjQOUAg64AgIAAgAybAGkAyWe' +
            'AQAyAA4kJVYBpgMBVAI8AUj5A5AEJgA+AA4MDqACDiQatAEmkAECDA48AoQBJdQDbZAEGawIMaQGMcwHPeAGASQNSAEAASQN4AMBJA2AAwEkDUgBAAEkDagBAaAFASQNmA' +
            'YlAtACGbQBbj3wB4UB/DphCKwCDhnAB6kBkAEBJBp5zAEaDGHMAQ6FAZABARgBDoUBiAVKVAIMekgEAAINbD1uPZ4BCAFsPZQIVeADAgDxB9ACGRokMiUMAjwaJQIZDtQD' +
            'DTB57AM9rAI9bCWOA4gCDhgNDPUUJrQEAgAyAAIwAmAluAJiYBkO9AImDA4AGYQBvQaEBFYMDhmoARnYBPUL9BHKA4kCDvwZDTwNvAMNPA1UAQABAAEAAegCDfAEAUgCAB' +
            'oYAUgaJA08ARqQARoNGAFIDgGAARkAA5YCCAkxBTSqAQWuAgi1AQcADUMSGgBzEhoBMHmAAq0CggOpAQ4AJgAObAIAGjA+AAIAAgACJAR4DiQyMCYMGZIB4ANJjgwGBI4b' +
            'sAauAgDOB5UCygOhAnrxAdYD6wGcB+YoDYYBALYBGSbRBSYBJg3GAgGaAwECASYZAgFKDeYEGZYCAZ4BAXoBAhm2BPQXkjcZMvkPqAQBqAQBtAEBkAENsAk+nQFKvANt/A' +
            'RhALUBiAJhSAFIAUgBSAFIAUgBSAFIAcIHqQeuAgGiCIUB/hOtAoYBJQgmGKICYEowDjAaAfwHDSYYAqwIAiQx4AMZ3AgB1ANVpgOFAZAEDgGkA4UBtgHEAhrMBKoBhAEm' +
            'qAQBiAsmmAkO6AIC/OgEbfYFpKoPxQWQbRmKBaEFkBkaxALlAfQCDZABMlUmlALVCY4DvAkCJJ0KSAIYAiQCoAIOACblAeQEJlWkBgJhhAG9A7wDVqACegx5APUO4AM+DA' +
            '4MDmEYAlQCAA1sDST1JqSXCMUInLQGDbgFMewJvQNIhQEwMQMCbwaTAQEzAQMBDwEPAYcKgQP7IQ61AfcFDf8E1QOTAQINrgI9SmH2AgUCBQECBWIEDhIaAQIQAiUzAcsM' +
            'JQ4cMgYFBhFzBT6sAj6sAnqgCBk8DTwNPA0YGRAaEAFKbTIN',
    },
    4: {
        values: [0x0, 0x8000, 0x8, 0x8002, 0x3, 0x1, 0x5, 0x4, 0x8090, 0x8020, 0x8012, 0x8022, 0x80, 0x48, 0x40a, 0xa, 0x400, 0x8004, 0x408, 0x8003, 0x448, 0x8040, 0x2, 0x8100, 0x88, 0x8402, 0x8010, 0x480, 0x8400, 0x44a, 0x8430, 0x8080, 0x488, 0x440, 0x40, 0x8432, 0x48a, 0x8050, 0x8008, 0x8600, 0x7, 0x33, 0x4ba, 0x8420, 0x8422, 0x30, 0x90, 0x8032, 0x8410, 0x8412, 0x18, 0x800, 0x1000, 0x50, 0x8072, 0x8052, 0x8a],
        runs:
            'yAPmAckHRhQNFEYh8QEhDRSjBH8URhSmCw0UDR0UHaYLfxSgDjtGAkYCDgIcAg0SAh07OQ4mAg8OABwCcgKwAgHbAwGwAgKwAjqwAgHbAwGwAgKwAgET7BU6rgEBkwc6oA' +
            'I63RIBA64JAzo8c3XJAwM6dYMIdZ4C2gYBhQhzPKwB+AyYIwM6A+wd4QNIAxnnAfMBDkhHgQEOPKwCqwJIxAED1wMDnwfiIgWTA+kBoQKxBawBSDo5GXOdAkcDEHUAAwB1' +
            'kQcA1wLZAtkK5wGsATyhDgKCBAMBA3MDrAEDAQOCBAOvDQPnCQMBA3MDrAEDAQPnCTyCBALoAT6QAzysATzYBjysATz0BDwBPK0FrgE6PDqgAjqgAjo8OpIDOjyiEqwFvh' +
            'A5GRCdAvcQyAOUBwXOCwAEAD0ABAUABY8DywvkAXOCCHQ5Ajk7vwSdAq8NJ4IEkwOwAT0FeD6eBjoE0ysAAdsCAAU9sAE8PgJ2BTqBBHM7AdcGAQX2DM4LOZknvgQBnwqh' +
            'DswDPAJyAZ10PgDOFzkEAXmVA7IBBDkBrwFyggQ/rAUDAY8D5QEABXKQAzk6Oa4JANcCAAFyrAE5BAF5sQE5QDlABAGsBToAcz/zBDo7nQICnQI+OZ4CqwE6Oa4JANcCAD' +
            'oAOgA6OSgAeT+rAT85PwRyBdYCrAEAAZAHPnMFugQ+OZADEQA6EQCuCQDXAgA6AOUBOQQBeeoBAD8HAEAEOQGeBjo/rAUCngYFcpADOTo5rgkA1wIAOgDlATkEAQcGB7EB' +
            'OUA5QASPAwXkAToAcz/zBAIB1wYFAQCeAnJzAKwBcjoAAQA6cjpyc3L0BKsBQAZAcnkAeQQ5AdkOkQOBBJADAHMA5wkAggQA5QFyAXiyAQB4AHgE1gI+ADqdAjo/ygsC5A' +
            'GQAwBzAOcJAIIEAOUBOQQB3QIAeQBABgTXBgEAOj+sBTvJB5ADAHMA5wkA2AZyAXmxAQB5AHkEyQc6P/QIAp4C5AHKB3KgCgDJAwABOdcCcgSrAXl4AAYAlgPJB0CsBZMP' +
            'EQERkAMAEQZKowIEqwECrgIAkwPpFToAATk6AAE5AZ0CrAEA1wIAcwABAAE5OgBzEQZKowIAPxE59QEAAQDoAQXlBTrZDgF0ngbmAT2fArsIAgQCBAIEqwFPkAMAzA+rAb' +
            'IFBQA/dgA9rAGrAZQDANAPAJEDBJ8CADv3FNsSQLEBB7EBBQQAPTk+AdcGngJAP6wBdwEHOTpA5AFzsQGtBQVAP7MCBAEW5QU7vhCBBNsSAAFy0ifkAewd5AGKJJ0CiSAA' +
            'rAE51wIAAQCsATnpEQCsATmhDgCsATnXAgABAKwBOZ8GAPkYAKwBObMdqwEFAq4N2AaDBJ0CtSXzBNSTAjmQA4EEkgvkAfsgcnOeBq0FAKwBPwW6BMoHPwW6BMoHP/MErQ' +
            'UAcwA/8wSTD6EHedwClgMFOb4EcgFyAgEEzBN3B5AHkw8R3BaPA+kRBQG0JRGEDHJ4sgE/d50CBZ0CdqsBAp4G9gw55QG6BKISnQKXB9cCnwrpDecJP3mLZbABAL8UBAfq' +
            'AQcG6wEGBxbXAvQIgwTMA8oDcj4A9gwAPj9APxZyOpcjzA85pAIG2wI5PfQIc4EE9gygArk5lBPRG7UlsAH3BOsJ5gk9hkWsAdQnngKwCTmgAjnAEDmgAjmSAwADAAMAAw' +
            'CxDTmXFwDZAg4cgAF1ANkCgAGuATmgAgCAAa8FgAE5dQDZAkeQB60COUU5RbsIggFyEIEEEBKsBQL1DAGPAwJLORyBBAJLcuUBugTKAw31BJELpQ6eBjsBrQEBO4IEAgF0' +
            '5QGfAgECAQIBAqwBArsEO6wB5gHlAa0BAQLXBukR1gK7ORI7S8t5Od5Tnwr4ENgKvATQI6cirQkSdEs7S/scS5mVATm+DHKtAdwarQEArQE5hQwAlA8AAgCtAXICANgCOd' +
            'gCkxMCcqEKAOcFAOYBOa0BAAJyrwmBBISzAa0J0BurAekNOeCUAXLmAdpLvxQAvxQA2AYArQU5xSyfAvQIvhCBBM4XyAMB1wbnCcgD1wIA1wIA1wIA1wIA1wIA1wIA1wIA' +
            '1wIA7A2+FA+XI5MLAJon8wTvXpEL9QSrAX4QAgFQqwFFqwE7jwMQcgLfA6ECEB4jHiMeO4kBOgA7AMMECwkLCQsJCwkLCQsJCwkLCQsJCwkLCQtCCwkLCQumAkQJRAlECU' +
            'QJROEKOWJjKywJLcIECggKCAoICggKCAoICggKCAoICggKCApBCggKCAqlAkMIQwhDCEMIQ98GGghTQQpTtQEuLzAxGuQB6RFy+haiEgA7qwGDBKAKjwPND/ME8QawDboE' +
            'kwvzBAKeBukNgQT4EJ4G2QbwFADJceTyFoEEiRyC6UijGq2GBHKIGPgYrXdy2AaBBDq7COgNOa0FBHfIAz0AD6AK7y3oCckE/iwPOzrFMNcCBXMFrAEF5wlAPwetAbsI3B' +
            'blBeoVAKUGBKQehAzqAXYWAOcJlQN3ABaTTOkRowJAPzk+yANzBZADBaLBAczuJsMo+scD+8cDx6EWnIYBOesZ5AH4Lr0Q1wLzBOUB5AEBBIIEAq0FAOUBAAEAOgA6ANQv' +
            'oA6boQHJB4gcOc4XrxH0BDs53AbXBtoCgQRJhBAQyAMCEDsSABASABCrAeUBANc7qwF+IEUbfhgMGwwb/wQYIBgMG7ALDBsMJAwksAsMGAwgRc0BNaYENvETcMMNcrICOb' +
            'ICObICOYcBcooBOIoBAOMCrAU7OQ==',
    },
};

// @transient(constant tables, built at the first use)
const caseTables: [lower: Uint16Array | null, upper: Uint16Array | null] = [null, null];
// @transient(constant tables, built at the first use)
const typeTables = new Map<number, Uint16Array>();

/** Unit to its capital (`upper`) or small letter; a unit without one stays. */
export function caseTable(upper: boolean): Uint16Array {
    const index = upper ? 1 : 0;
    let table = caseTables[index];
    if (table) return table;
    table = Uint16Array.from({ length: 0x10000 }, (_, unit) => unit);
    for (let i = 0; i < CASE_RUNS.length; i += 4) {
        const last = CASE_RUNS[i + 1]!, step = CASE_RUNS[i + 2]!, distance = CASE_RUNS[i + 3]!;
        for (let unit = CASE_RUNS[i]!; unit <= last; unit += step) {
            if (upper) table[unit] = unit + distance;
            else table[unit + distance] = unit;
        }
    }
    return caseTables[index] = table;
}

/** CharUpperBuffW and CharLowerBuffW: one unit in, one unit out. */
export function changeCase(text: string, upper: boolean): string {
    const table = caseTable(upper);
    let result = '';
    for (let i = 0; i < text.length; i++) result += String.fromCharCode(table[text.charCodeAt(i)]!);
    return result;
}

/** The type words of GetStringTypeW for CT_CTYPE1 (1), CT_CTYPE2 (2) or CT_CTYPE3 (4). */
export function typeTable(infoType: 1 | 2 | 4): Uint16Array {
    let table = typeTables.get(infoType);
    if (table) return table;
    const { values, runs } = TYPES[infoType], bytes = atob(runs);
    table = new Uint16Array(0x10000);
    for (let i = 0, unit = 0; i < bytes.length;) {
        let run = 0, scale = 1, byte: number;
        do {
            byte = bytes.charCodeAt(i++);
            run += (byte & 0x7F) * scale;
            scale *= 128;
        } while (byte & 0x80);
        const end = unit + Math.floor(run / values.length) + 1;
        table.fill(values[run % values.length]!, unit, end);
        unit = end;
    }
    typeTables.set(infoType, table);
    return table;
}

export const C1_UPPER = 0x1, C1_LOWER = 0x2, C1_DIGIT = 0x4, C1_ALPHA = 0x100;
export const C3_KATAKANA = 0x10, C3_HIRAGANA = 0x20;

/** The CT_CTYPE1 bits of a UTF-16 unit. */
export const characterType = (unit: number): number => typeTable(1)[unit & 0xFFFF]!;
