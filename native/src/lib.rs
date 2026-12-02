//! Node-API bindings. The real logic lives in the two modules and knows
//! nothing about Node, so it can be unit tested with plain `cargo test`.

mod metadata;
mod thumbnail;

use napi::bindgen_prelude::Buffer;
use napi::{Error, Result};
use napi_derive::napi;

#[napi(object)]
pub struct StripOptions {
    pub exif: Option<bool>,
    pub gps: Option<bool>,
    pub iptc: Option<bool>,
    pub icc: Option<bool>,
}

/// Returns `null` for unsupported extensions, like the JS `stripBuffer`.
#[napi(catch_unwind)]
pub fn strip_buffer(buf: Buffer, ext: String, opts: StripOptions) -> Result<Option<Buffer>> {
    let opts = metadata::Options {
        exif: opts.exif.unwrap_or(false),
        gps: opts.gps.unwrap_or(false),
        iptc: opts.iptc.unwrap_or(false),
        icc: opts.icc.unwrap_or(false),
    };
    metadata::strip(&buf, &ext, opts)
        .map(|out| out.map(Buffer::from))
        .map_err(|e| Error::from_reason(e.to_string()))
}

/// Synchronous on purpose: it is only called from thumbnail-worker.js, which
/// already provides the off-main-thread pool and the job priority queue.
#[napi(catch_unwind)]
pub fn make_thumbnail(
    src: String,
    dest: String,
    max_dimension: u32,
    quality: Option<String>,
    format: Option<String>,
) -> Result<()> {
    thumbnail::generate(
        src.as_ref(),
        dest.as_ref(),
        max_dimension,
        quality.as_deref().unwrap_or("normal"),
        format.as_deref().unwrap_or("jpeg"),
    )
    .map_err(|e| Error::from_reason(e.to_string()))
}
