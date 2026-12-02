//! Port of src/main/metadata.js: drop the JPEG segments / PNG chunks that
//! carry the selected metadata and copy everything else through untouched.
//!
//! As in the JS version, EXIF or GPS removes the whole Exif APP1 segment
//! (embedded thumbnail included).

use std::fmt;

#[derive(Clone, Copy, Default)]
pub struct Options {
    pub exif: bool,
    pub gps: bool,
    pub iptc: bool,
    pub icc: bool,
}

#[derive(Debug, PartialEq)]
pub struct Truncated;

impl fmt::Display for Truncated {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("file is truncated or malformed")
    }
}

/// `Ok(None)` means the format isn't supported.
pub fn strip(buf: &[u8], ext: &str, opts: Options) -> Result<Option<Vec<u8>>, Truncated> {
    match ext.to_ascii_lowercase().as_str() {
        ".jpg" | ".jpeg" => strip_jpeg(buf, opts).map(Some),
        ".png" => strip_png(buf, opts).map(Some),
        _ => Ok(None),
    }
}

fn strip_jpeg(buf: &[u8], opts: Options) -> Result<Vec<u8>, Truncated> {
    if !buf.starts_with(&[0xff, 0xd8]) {
        return Ok(buf.to_vec());
    }
    let mut out = buf[..2].to_vec();
    let mut offset = 2;
    while offset + 1 < buf.len() && buf[offset] == 0xff {
        let marker = buf[offset + 1];
        match marker {
            // Start of scan: no more markers to parse.
            0xda => break,
            // Standalone markers with no length.
            0x01 | 0xd0..=0xd9 => {
                out.extend_from_slice(&buf[offset..offset + 2]);
                offset += 2;
            }
            _ => {
                let len = buf.get(offset + 2..offset + 4).ok_or(Truncated)?;
                let len = usize::from(u16::from_be_bytes([len[0], len[1]]));
                // Clamp like Buffer.subarray does for an over-long segment.
                let end = (offset + 2 + len).min(buf.len());
                let payload = buf.get(offset + 4..end).unwrap_or(&[]);
                let drop = match marker {
                    // XMP also uses APP1, so check the Exif signature.
                    0xe1 => (opts.exif || opts.gps) && payload.starts_with(b"Exif\0\0"),
                    0xed => opts.iptc,
                    0xe2 => opts.icc && payload.starts_with(b"ICC_PROFILE"),
                    _ => false,
                };
                if !drop {
                    out.extend_from_slice(&buf[offset..end]);
                }
                offset = end;
            }
        }
    }
    // Scan data, plus anything we couldn't parse. Never throw bytes away.
    out.extend_from_slice(&buf[offset..]);
    Ok(out)
}

fn strip_png(buf: &[u8], opts: Options) -> Result<Vec<u8>, Truncated> {
    if buf.len() < 4 {
        return Err(Truncated);
    }
    if !buf.starts_with(&[0x89, b'P', b'N', b'G']) {
        return Ok(buf.to_vec());
    }
    let mut out = buf.get(..8).ok_or(Truncated)?.to_vec();
    let mut offset = 8;
    while offset < buf.len() {
        let header = buf.get(offset..offset + 8).ok_or(Truncated)?;
        let len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        let kind = &header[4..8];
        // length + type + data + crc
        let end = offset.saturating_add(len).saturating_add(12).min(buf.len());
        let drop = match kind {
            b"eXIf" => opts.exif || opts.gps,
            b"iCCP" => opts.icc,
            b"tEXt" | b"zTXt" | b"iTXt" => opts.iptc || opts.exif,
            _ => false,
        };
        if !drop {
            out.extend_from_slice(&buf[offset..end]);
        }
        offset = end;
        if kind == b"IEND" {
            break;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: Options = Options { exif: true, gps: true, iptc: true, icc: true };

    #[test]
    fn drops_exif_but_keeps_xmp_and_scan() {
        let exif = b"\xff\xe1\x00\x08Exif\0\0";
        let xmp = b"\xff\xe1\x00\x06http";
        let scan = b"\xff\xda\x00\x02data\xff\xd9";
        let input = [&b"\xff\xd8"[..], exif, xmp, scan].concat();
        let expected = [&b"\xff\xd8"[..], xmp, scan].concat();
        assert_eq!(strip(&input, ".JPG", ALL), Ok(Some(expected)));
    }

    #[test]
    fn drops_png_text_chunk() {
        let sig = b"\x89PNG\r\n\x1a\n";
        let text = b"\0\0\0\x01tEXtaCRC!";
        let end = b"\0\0\0\0IENDCRC!";
        let input = [&sig[..], text, end].concat();
        assert_eq!(strip(&input, ".png", ALL), Ok(Some([&sig[..], end].concat())));
    }

    #[test]
    fn malformed_input_does_not_panic_or_lose_bytes() {
        assert_eq!(strip(b"\xff\xd8\xff\xe1\x00", ".jpg", ALL), Err(Truncated));
        let junk = b"\xff\xd8junk".to_vec();
        assert_eq!(strip(&junk, ".jpg", ALL), Ok(Some(junk.clone())));
        assert_eq!(strip(b"x", ".gif", ALL), Ok(None));
    }
}
