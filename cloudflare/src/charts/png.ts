/**
 * Minimal indexed-colour PNG encoder. The image data is compressed by the runtime's
 * CompressionStream('deflate') (zlib framing, which is what PNG IDAT expects), so no
 * native or wasm dependency is needed in the Worker.
 */
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length),
    view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

export async function deflate(data: Uint8Array<ArrayBuffer>) {
  const stream = new CompressionStream('deflate'),
    writer = stream.writable.getWriter();
  // Do not await the write: the readable side must be drained concurrently.
  void writer.write(data);
  void writer.close();
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

/**
 * Encodes `pixels` (one palette index per pixel, row-major) as an indexed PNG: 4 bits per
 * pixel for up to 16 colours (half the bytes to compress), otherwise 8. `palette` holds
 * 0xRRGGBB colours; at most 256.
 */
export async function encodePng(
  width: number,
  height: number,
  palette: readonly number[],
  pixels: Uint8Array,
): Promise<Uint8Array> {
  if (!palette.length || palette.length > 256) throw new Error('PNG palette needs 1–256 colours.');
  if (pixels.length !== width * height) throw new Error('Pixel buffer does not match the size.');
  const depth = palette.length <= 16 ? 4 : 8,
    stride = (depth === 4 ? Math.ceil(width / 2) : width) + 1,
    raw = new Uint8Array(stride * height);
  // Filter type 0 (None) on every scanline: flat chart colours compress well without filtering.
  if (depth === 8)
    for (let y = 0; y < height; y++)
      raw.set(pixels.subarray(y * width, (y + 1) * width), y * stride + 1);
  else
    for (let y = 0, i = 0; y < height; y++) {
      let o = y * stride + 1;
      for (let x = 0; x < width; x += 2, i += 2)
        raw[o++] = (pixels[i] << 4) | (x + 1 < width ? pixels[i + 1] & 15 : 0);
      if (width % 2) i--;
    }
  const header = new Uint8Array(13),
    view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([depth, 3, 0, 0, 0], 8);
  const plte = new Uint8Array(palette.length * 3);
  palette.forEach((rgb, i) => plte.set([(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255], i * 3));
  const parts = [
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', header),
    chunk('PLTE', plte),
    chunk('IDAT', await deflate(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
