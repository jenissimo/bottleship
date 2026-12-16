//! unpack-buffered — BottleShip's owned archive/codec decompression library.
//!
//! Consolidates the decompression primitives the game-ingestion pipeline needs
//! into one maintained Rust→wasm crate (replacing a scatter of hand-ports).
//!
//! All APIs operate on in-memory byte buffers — there is NO filesystem on
//! `wasm32-unknown-unknown`. Errors surface as JS exceptions (`Result<_, JsValue>`)
//! with a human-readable message rather than panicking.
//!
//! ## Exposed (wasm-bindgen) API
//! - `extract_7z(bytes) -> Array<{ name: string, data: Uint8Array }>`
//! - `inflate_raw(bytes, expected_size?) -> Uint8Array`
//! - `lzma_decode(props, dict_size, data, out_size) -> Uint8Array`

use std::io::{Cursor, Read, Write};

/// Hard memory/output caps for untrusted guest archives on 32-bit wasm32.
/// Large enough for valid WGB/installer payloads while preventing OOM DoS.
const MAX_INFLATE_BYTES: usize = 256 * 1024 * 1024; // 256 MiB
const MAX_7Z_ENTRY_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB
const MAX_7Z_TOTAL_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB
const MAX_7Z_ENTRIES: usize = 65_536;
const MAX_LZMA_OUT_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB
const MAX_LZMA_DICT_BYTES: u32 = 64 * 1024 * 1024; // 64 MiB
const PREALLOC_CAP: usize = 1024 * 1024; // 1 MiB

/// One decoded archive entry, collected with only sevenz_rust2::Error in scope
/// (the for_each_entries closure cannot return JsValue).
struct RawEntry {
    name: String,
    data: Vec<u8>,
}

use wasm_bindgen::prelude::*;

// ---------------------------------------------------------------------------
// 7z extraction
// ---------------------------------------------------------------------------

/// Extract every entry from an in-memory 7z archive.
///
/// Returns a JS `Array` of `{ name: string, data: Uint8Array }`. Directory
/// entries are skipped (only files are returned). Unsupported coders (BCJ2,
/// PPMd, AES-encrypted streams) surface as a JS exception with a clear message.
#[wasm_bindgen]
pub fn extract_7z(bytes: &[u8]) -> Result<js_sys::Array, JsValue> {
    let entries = extract_7z_with_limits(
        bytes,
        MAX_7Z_ENTRY_BYTES,
        MAX_7Z_TOTAL_BYTES,
        MAX_7Z_ENTRIES,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    let out = js_sys::Array::new();
    for e in entries {
        let obj = js_sys::Object::new();
        set_prop(&obj, "name", &JsValue::from_str(&e.name))?;
        let arr = js_sys::Uint8Array::new_with_length(e.data.len() as u32);
        arr.copy_from(&e.data);
        set_prop(&obj, "data", &arr)?;
        out.push(&obj);
    }

    Ok(out)
}

fn extract_7z_with_limits(
    bytes: &[u8],
    max_entry_bytes: u64,
    max_total_bytes: u64,
    max_entries: usize,
) -> Result<Vec<RawEntry>, String> {
    use sevenz_rust2::ArchiveReader;

    let mut reader = ArchiveReader::new(Cursor::new(bytes), sevenz_rust2::Password::empty())
        .map_err(format_7z_err)?;
    if reader.archive().files.len() > max_entries {
        return Err(format!(
            "7z archive exceeds maximum entry count ({max_entries})"
        ));
    }
    let mut declared_total = 0u64;
    for entry in &reader.archive().files {
        if entry.is_directory() {
            continue;
        }
        let size = entry.size();
        if size > max_entry_bytes {
            return Err(format!(
                "7z entry '{}' declared size ({size} B) exceeds limit ({max_entry_bytes} B)",
                entry.name()
            ));
        }
        if size > max_total_bytes - declared_total {
            return Err(format!(
                "7z archive exceeds total output limit ({max_total_bytes} B)"
            ));
        }
        declared_total += size;
    }

    // Collect inside the closure using only sevenz errors (the closure must
    // return Result<bool, sevenz_rust2::Error>), then marshal to JS afterward.
    let mut entries: Vec<RawEntry> = Vec::new();
    let mut total_bytes: u64 = 0;

    reader
        .for_each_entries(|entry, rdr| {
            if entry.is_directory() {
                return Ok(true);
            }
            let remaining_total = max_total_bytes.saturating_sub(total_bytes);
            let entry_cap = max_entry_bytes.min(remaining_total);

            // Cap pre-allocation to avoid OOM from forged header sizes and
            // avoid u64->usize truncation on 32-bit wasm32.
            let prealloc = usize::try_from(entry.size().min(entry_cap))
                .unwrap_or(PREALLOC_CAP)
                .min(PREALLOC_CAP);
            let mut data = Vec::with_capacity(prealloc);

            // Read at most entry_cap + 1 bytes so streams exceeding the cap
            // are rejected even if entry.size() under-reported the true size.
            rdr.take(entry_cap.saturating_add(1))
                .read_to_end(&mut data)?;
            if data.len() as u64 > entry_cap {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!(
                        "7z entry '{}' decompressed size exceeds limit ({entry_cap} B)",
                        entry.name()
                    ),
                )
                .into());
            }

            total_bytes = total_bytes.saturating_add(data.len() as u64);
            entries.push(RawEntry {
                name: entry.name().to_string(),
                data,
            });
            Ok(true)
        })
        .map_err(format_7z_err)?;

    Ok(entries)
}

fn set_prop(obj: &js_sys::Object, key: &str, val: &JsValue) -> Result<(), JsValue> {
    js_sys::Reflect::set(obj, &JsValue::from_str(key), val)
        .map(|_| ())
        .map_err(|_| JsValue::from_str("failed to set object property"))
}

fn format_7z_err(e: sevenz_rust2::Error) -> String {
    // Surface unsupported-coder cases with a recognisable, actionable message.
    let msg = e.to_string();
    let hint = if msg.contains("BCJ2") {
        " (BCJ2 filter not supported)"
    } else if msg.contains("PPMd") || msg.contains("PPMD") {
        " (PPMd coder not supported in this build)"
    } else if msg.contains("password") || msg.contains("AES") || msg.contains("encrypt") {
        " (AES-encrypted archives not supported)"
    } else {
        ""
    };
    format!("7z extraction failed: {msg}{hint}")
}

// ---------------------------------------------------------------------------
// raw DEFLATE
// ---------------------------------------------------------------------------

/// Inflate a raw DEFLATE stream (no zlib/gzip header).
///
/// Output grows up to `expected_size` when provided, with an absolute upper bound.
#[wasm_bindgen]
pub fn inflate_raw(bytes: &[u8], expected_size: Option<u32>) -> Result<Vec<u8>, JsValue> {
    inflate_raw_with_limit(bytes, expected_size, MAX_INFLATE_BYTES)
        .map_err(|e| JsValue::from_str(&e))
}

fn inflate_raw_with_limit(
    bytes: &[u8],
    expected_size: Option<u32>,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let limit = match expected_size {
        Some(n) => {
            let requested = usize::try_from(n)
                .map_err(|_| format!("inflate_raw failed: expected_size ({n}) exceeds usize"))?;
            if requested > max_bytes {
                return Err(format!(
                    "inflate_raw failed: expected_size ({requested} B) exceeds limit ({max_bytes} B)"
                ));
            }
            requested
        }
        None => max_bytes,
    };

    miniz_oxide::inflate::decompress_to_vec_with_limit(bytes, limit)
        .map_err(|e| format!("inflate_raw failed: {:?}", e.status))
}

// ---------------------------------------------------------------------------
// LZMA1
// ---------------------------------------------------------------------------

/// Decode a raw LZMA1 stream given explicit props, dictionary size, and the
/// uncompressed output size.
///
/// `props` is the 5-byte LZMA props header in the *standard* encoding
/// (1 byte lc/lp/pb + 4 bytes LE dict size). If only the 1-byte lc/lp/pb is
/// supplied, `dict_size` is used to synthesise the 4 dict bytes.
#[wasm_bindgen]
pub fn lzma_decode(
    props: &[u8],
    dict_size: u32,
    data: &[u8],
    out_size: u64,
) -> Result<Vec<u8>, JsValue> {
    lzma_decode_with_limits(
        props,
        dict_size,
        data,
        out_size,
        MAX_LZMA_OUT_BYTES,
        MAX_LZMA_DICT_BYTES,
    )
    .map_err(|e| JsValue::from_str(&e))
}

struct BoundedWriter<'a> {
    inner: &'a mut Vec<u8>,
    max_bytes: usize,
}

impl Write for BoundedWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let remaining = self.max_bytes.saturating_sub(self.inner.len());
        if buf.len() > remaining {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "decompressed output exceeds maximum allowed size",
            ));
        }
        self.inner.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn lzma_decode_with_limits(
    props: &[u8],
    dict_size: u32,
    data: &[u8],
    out_size: u64,
    max_out_bytes: u64,
    max_dict_bytes: u32,
) -> Result<Vec<u8>, String> {
    use lzma_rs::decompress::{Options, UnpackedSize};

    if out_size > max_out_bytes {
        return Err(format!(
            "lzma_decode failed: out_size ({out_size} B) exceeds limit ({max_out_bytes} B)"
        ));
    }
    let max_out_usize = usize::try_from(out_size)
        .map_err(|_| format!("lzma_decode failed: out_size ({out_size} B) exceeds usize"))?;

    // lzma-rs parses a 5-byte props header (1 byte lc/lp/pb + 4 bytes LE dict
    // size) from the stream, then the compressed payload. We pass the
    // uncompressed size out-of-band via UnpackedSize::UseProvided, so the 8-byte
    // size field is NOT part of the framing here.
    let mut header = [0; 5];
    let effective_dict_size = match props {
        [first, d0, d1, d2, d3, ..] => {
            header = [*first, *d0, *d1, *d2, *d3];
            u32::from_le_bytes([*d0, *d1, *d2, *d3])
        }
        [first, ..] => {
            header[0] = *first;
            header[1..].copy_from_slice(&dict_size.to_le_bytes());
            dict_size
        }
        [] => return Err("lzma_decode: empty props".to_string()),
    };
    if effective_dict_size > max_dict_bytes {
        return Err(format!(
            "lzma_decode failed: dict_size ({effective_dict_size} B) exceeds limit ({max_dict_bytes} B)"
        ));
    }

    let mut input = Cursor::new(header).chain(Cursor::new(data));
    let mut out: Vec<u8> = Vec::with_capacity(max_out_usize.min(PREALLOC_CAP));

    let opts = Options {
        unpacked_size: UnpackedSize::UseProvided(Some(out_size)),
        ..Default::default()
    };

    {
        let mut writer = BoundedWriter {
            inner: &mut out,
            max_bytes: max_out_usize,
        };
        lzma_rs::lzma_decompress_with_options(&mut input, &mut writer, &opts)
            .map_err(|e| format!("lzma_decode failed: {e:?}"))?;
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored_deflate_block(payload: &[u8]) -> Vec<u8> {
        assert!(payload.len() <= u16::MAX as usize);
        let len = payload.len() as u16;
        let nlen = !len;
        let mut out = Vec::with_capacity(5 + payload.len());
        out.push(0x01); // BFINAL=1, BTYPE=00 (uncompressed stored block)
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&nlen.to_le_bytes());
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn inflate_raw_allows_valid_data_within_limits() {
        let raw = stored_deflate_block(b"hello");
        assert_eq!(inflate_raw_with_limit(&raw, Some(5), 64).unwrap(), b"hello");
        assert_eq!(inflate_raw_with_limit(&raw, None, 64).unwrap(), b"hello");
    }

    #[test]
    fn inflate_raw_rejects_exceeding_expected_size_without_unbounded_fallback() {
        let raw = stored_deflate_block(&[b'a'; 20]);
        let err = inflate_raw_with_limit(&raw, Some(10), 64).unwrap_err();
        assert!(err.contains("inflate_raw failed"), "unexpected err: {err}");
    }

    #[test]
    fn inflate_raw_rejects_none_when_stream_exceeds_max_limit() {
        let raw = stored_deflate_block(&[b'b'; 20]);
        let err = inflate_raw_with_limit(&raw, None, 16).unwrap_err();
        assert!(err.contains("inflate_raw failed"), "unexpected err: {err}");
    }

    #[test]
    fn inflate_raw_rejects_forged_large_expected_size() {
        let raw = stored_deflate_block(b"ok");
        let err = inflate_raw_with_limit(&raw, Some(u32::MAX), 1024).unwrap_err();
        assert!(err.contains("exceeds limit"), "unexpected err: {err}");
    }

    #[test]
    fn lzma_decode_allows_valid_zero_length_stream() {
        let out = lzma_decode_with_limits(&[0x5d], 4096, &[0u8; 5], 0, 1024, 65_536).unwrap();
        assert!(out.is_empty());
    }

    #[test]
    fn lzma_decode_rejects_oversized_out_size_and_dict_size() {
        let err_out =
            lzma_decode_with_limits(&[0x5d], 4096, &[0u8; 5], u64::MAX, 1024, 65_536).unwrap_err();
        assert!(err_out.contains("out_size"), "unexpected err: {err_out}");

        let err_dict_arg =
            lzma_decode_with_limits(&[0x5d], u32::MAX, &[0u8; 5], 0, 1024, 65_536).unwrap_err();
        assert!(
            err_dict_arg.contains("dict_size"),
            "unexpected err: {err_dict_arg}"
        );

        let forged_props = [0x5d, 0xff, 0xff, 0xff, 0xff];
        let err_dict_hdr =
            lzma_decode_with_limits(&forged_props, 4096, &[0u8; 5], 0, 1024, 65_536).unwrap_err();
        assert!(
            err_dict_hdr.contains("dict_size"),
            "unexpected err: {err_dict_hdr}"
        );
    }

    #[test]
    fn extract_7z_rejects_invalid_archive_cleanly() {
        let err = extract_7z_with_limits(b"not-a-7z", 1024, 2048, 16)
            .err()
            .expect("invalid archive must be rejected");
        assert!(
            err.contains("7z extraction failed"),
            "unexpected err: {err}"
        );
    }
}
