// Displayed pixel size of an image, read from its header: a few small reads
// instead of decoding the whole file.
const fs = require('fs');
const { readJpegOrientation } = require('./exif-orientation');

// Resolves with { w, h }, or null if the file can't be read or understood.
async function readDimensions(filePath) {
  let fh;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const read = async (pos, len) => {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      return buf.subarray(0, bytesRead);
    };
    const head = await read(0, 32);
    let dims = null;
    if (head.readUInt16BE(0) === 0xffd8) dims = await jpeg(read);
    else if (head.toString('latin1', 1, 4) === 'PNG') dims = { w: head.readUInt32BE(16), h: head.readUInt32BE(20) };
    else if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') dims = webp(head);
    else if (['II*\0', 'MM\0*'].includes(head.toString('latin1', 0, 4))) dims = await tiff(read, head);
    if (!dims || !dims.w || !dims.h) return null;
    // Orientations 5-8 include a quarter turn.
    return dims.orientation >= 5 && dims.orientation <= 8 ? { w: dims.h, h: dims.w } : { w: dims.w, h: dims.h };
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function jpeg(read) {
  let pos = 2;
  for (let i = 0; i < 1000; i++) {
    const seg = await read(pos, 9);
    if (seg.length < 9 || seg[0] !== 0xff) return null;
    const marker = seg[1];
    if (marker === 0xff) { pos += 1; continue; } // padding
    // Start of frame: C0-CF except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { h: seg.readUInt16BE(5), w: seg.readUInt16BE(7), orientation: readJpegOrientation(await read(0, 70000)) };
    }
    pos += 2 + seg.readUInt16BE(2);
  }
  return null;
}

function webp(head) {
  const format = head.toString('latin1', 12, 16);
  if (format === 'VP8X') return { w: head.readUIntLE(24, 3) + 1, h: head.readUIntLE(27, 3) + 1 };
  if (format === 'VP8L') {
    const bits = head.readUInt32LE(21);
    return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (format === 'VP8 ') return { w: head.readUInt16LE(26) & 0x3fff, h: head.readUInt16LE(28) & 0x3fff };
  return null;
}

async function tiff(read, head) {
  const le = head[0] === 0x49;
  const u16 = (b, o) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (b, o) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
  const ifd = u32(head, 4);
  const count = u16(await read(ifd, 2), 0);
  const entries = await read(ifd + 2, count * 12);
  const tag = {};
  for (let o = 0; o + 12 <= entries.length; o += 12) {
    tag[u16(entries, o)] = u16(entries, o + 2) === 3 ? u16(entries, o + 8) : u32(entries, o + 8); // SHORT or LONG
  }
  return { w: tag[256], h: tag[257], orientation: tag[274] };
}

module.exports = { readDimensions };
