/**
 * Pure TypeScript Binary JPEG EXIF / GPS / XMP / IPTC / Comment & Post-EOI Trailer Stripper.
 * Zero Node/Expo native dependencies (runs identically in Hermes & Node/Jest).
 *
 * - Strips APP1 (0xFFE1: EXIF, GPS IFD, XMP), APP2-APP15 (0xFFE2..0xFFEF: ICC/IPTC/vendor),
 *   and COM (0xFFFE) segments across both baseline and progressive multi-scan JPEGs.
 * - Truncates any trailing bytes appended after EOI (0xFFD9), such as Motion Photo video/GPS trailers.
 * - Preserves SOI, APP0 (JFIF), DQT, DHT, DRI, SOF*, SOS headers, and entropy-coded scan streams.
 */

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function buildDecodeTable(): Int16Array {
  const table = new Int16Array(256);
  table.fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
}

const BASE64_DECODE_TABLE = buildDecodeTable();

function byteAt(bytes: Uint8Array, index: number): number {
  const value = bytes[index];
  if (value === undefined) {
    throw new RangeError(`Unexpected out-of-bounds byte read at offset ${index}.`);
  }
  return value;
}

/**
 * Decodes a standard RFC 4648 Base64 string into a `Uint8Array`.
 */
export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  if (clean.length === 0) {
    return new Uint8Array(0);
  }
  if (clean.length % 4 !== 0) {
    throw new Error('Invalid Base64 input length.');
  }

  let padding = 0;
  if (clean.endsWith('==')) {
    padding = 2;
  } else if (clean.endsWith('=')) {
    padding = 1;
  }

  const outLen = (clean.length / 4) * 3 - padding;
  const out = new Uint8Array(outLen);
  let outIdx = 0;

  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_DECODE_TABLE[clean.charCodeAt(i)] ?? -1;
    const c1 = BASE64_DECODE_TABLE[clean.charCodeAt(i + 1)] ?? -1;
    const ch2 = clean[i + 2];
    const ch3 = clean[i + 3];
    const c2 = ch2 === '=' ? 0 : (BASE64_DECODE_TABLE[clean.charCodeAt(i + 2)] ?? -1);
    const c3 = ch3 === '=' ? 0 : (BASE64_DECODE_TABLE[clean.charCodeAt(i + 3)] ?? -1);

    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      throw new Error('Invalid character encountered in Base64 input.');
    }

    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outLen) {
      out[outIdx] = (triple >> 16) & 0xff;
      outIdx += 1;
    }
    if (outIdx < outLen && ch2 !== '=') {
      out[outIdx] = (triple >> 8) & 0xff;
      outIdx += 1;
    }
    if (outIdx < outLen && ch3 !== '=') {
      out[outIdx] = triple & 0xff;
      outIdx += 1;
    }
  }

  return out;
}

const BASE64_CHAR_CODES = (() => {
  const arr = new Uint8Array(BASE64_ALPHABET.length);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    arr[i] = BASE64_ALPHABET.charCodeAt(i);
  }
  return arr;
})();
const EQUALS_CHAR_CODE = 61; // '='
const BASE64_ENCODE_BLOCK_BYTES = 3072; // Multiple of 3 -> 4096 base64 chars per slice

/**
 * Encodes a `Uint8Array` into a standard RFC 4648 Base64 string using bounded block buffers
 * to avoid per-triplet JS string/array allocations on large backup archives.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return '';
  }
  const chunks: string[] = [];
  const blockBuf = new Uint8Array((BASE64_ENCODE_BLOCK_BYTES / 3) * 4);

  for (let blockStart = 0; blockStart < bytes.length; blockStart += BASE64_ENCODE_BLOCK_BYTES) {
    const blockEnd = Math.min(bytes.length, blockStart + BASE64_ENCODE_BLOCK_BYTES);
    let outIdx = 0;

    for (let i = blockStart; i < blockEnd; i += 3) {
      const b0 = byteAt(bytes, i);
      const hasB1 = i + 1 < bytes.length;
      const hasB2 = i + 2 < bytes.length;
      const b1 = hasB1 ? byteAt(bytes, i + 1) : 0;
      const b2 = hasB2 ? byteAt(bytes, i + 2) : 0;

      const triple = (b0 << 16) | (b1 << 8) | b2;
      blockBuf[outIdx++] = BASE64_CHAR_CODES[(triple >> 18) & 0x3f]!;
      blockBuf[outIdx++] = BASE64_CHAR_CODES[(triple >> 12) & 0x3f]!;
      blockBuf[outIdx++] = hasB1 ? BASE64_CHAR_CODES[(triple >> 6) & 0x3f]! : EQUALS_CHAR_CODE;
      blockBuf[outIdx++] = hasB2 ? BASE64_CHAR_CODES[triple & 0x3f]! : EQUALS_CHAR_CODE;
    }

    chunks.push(String.fromCharCode(...blockBuf.subarray(0, outIdx)));
  }

  return chunks.join('');
}

function isStrippableMetadataMarker(marker: number): boolean {
  // Strip APP1 (0xE1: EXIF/GPS/XMP), APP3..APP13 (0xE3..0xED), APP15 (0xEF), and COM (0xFE).
  // Preserve APP2 (0xE2: ICC profile) and APP14 (0xEE: Adobe color transform) so colors stay accurate.
  return (
    marker === 0xe1 ||
    (marker >= 0xe3 && marker <= 0xed) ||
    marker === 0xef ||
    marker === 0xfe
  );
}

function isStandaloneMarker(marker: number): boolean {
  // TEM (0x01), RST0..RST7 (0xD0..0xD7), SOI (0xD8), EOI (0xD9) — never 0x00 outside entropy scan
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9);
}

/**
 * Advances through entropy-coded scan bytes after an SOS header until the start (`0xFF`)
 * of the next real JPEG marker (ignoring `0xFF 0x00` stuffed bytes and `0xFF 0xD0..0xD7` restart markers).
 */
function findNextMarkerAfterEntropyScan(
  jpegBytes: Uint8Array,
  entropyStart: number
): number {
  let pos = entropyStart;
  while (pos < jpegBytes.length) {
    if (byteAt(jpegBytes, pos) !== 0xff) {
      pos += 1;
      continue;
    }

    const ffStart = pos;
    while (pos < jpegBytes.length && byteAt(jpegBytes, pos) === 0xff) {
      pos += 1;
    }
    if (pos >= jpegBytes.length) {
      throw new Error('Truncated JPEG entropy scan without EOI marker.');
    }

    const nextByte = byteAt(jpegBytes, pos);
    // 0x00 is a byte-stuffed literal 0xFF; 0xD0..0xD7 are RST0..RST7 restart markers inside scan data.
    if (nextByte === 0x00 || (nextByte >= 0xd0 && nextByte <= 0xd7)) {
      pos += 1;
      continue;
    }

    return ffStart;
  }

  throw new Error('Truncated JPEG image: missing EOI (0xFFD9) marker.');
}

/**
 * Strips all EXIF, GPS, XMP, IPTC, ICC, and COM metadata segments anywhere in a JPEG stream
 * (including between progressive scans) and truncates any trailing bytes after EOI (`0xFF 0xD9`).
 */
export function stripJpegMetadataBytes(jpegBytes: Uint8Array): Uint8Array {
  if (
    jpegBytes.length < 4 ||
    byteAt(jpegBytes, 0) !== 0xff ||
    byteAt(jpegBytes, 1) !== 0xd8
  ) {
    throw new Error('Invalid JPEG image: missing SOI marker (0xFFD8).');
  }

  const keptSlices: Uint8Array[] = [jpegBytes.subarray(0, 2)];
  let offset = 2;
  let sawEoi = false;

  while (offset < jpegBytes.length) {
    if (byteAt(jpegBytes, offset) !== 0xff) {
      throw new Error(`Malformed JPEG marker alignment at byte offset ${offset}.`);
    }

    while (offset < jpegBytes.length && byteAt(jpegBytes, offset) === 0xff) {
      offset += 1;
    }

    if (offset >= jpegBytes.length) {
      throw new Error('Truncated JPEG marker at end of stream.');
    }

    const markerStart = offset - 1;
    const marker = byteAt(jpegBytes, offset);
    offset += 1;

    if (marker === 0x00) {
      throw new Error(`Unexpected 0xFF00 outside entropy-coded scan at offset ${markerStart}.`);
    }

    // EOI (0xD9) terminates the JPEG stream; drop any appended trailer data after EOI.
    if (marker === 0xd9) {
      keptSlices.push(jpegBytes.subarray(markerStart, offset));
      sawEoi = true;
      break;
    }

    if (isStandaloneMarker(marker)) {
      keptSlices.push(jpegBytes.subarray(markerStart, offset));
      continue;
    }

    if (offset + 1 >= jpegBytes.length) {
      throw new Error(`Truncated JPEG segment length at byte offset ${offset}.`);
    }

    const segLength = (byteAt(jpegBytes, offset) << 8) | byteAt(jpegBytes, offset + 1);
    if (segLength < 2 || offset + segLength > jpegBytes.length) {
      throw new Error(`Invalid JPEG segment length (${segLength}) at offset ${offset}.`);
    }

    const segmentEnd = offset + segLength;

    // SOS (0xDA): keep SOS header + entropy scan bytes, then resume marker inspection at next marker.
    if (marker === 0xda) {
      const nextMarkerOffset = findNextMarkerAfterEntropyScan(jpegBytes, segmentEnd);
      keptSlices.push(jpegBytes.subarray(markerStart, nextMarkerOffset));
      offset = nextMarkerOffset;
      continue;
    }

    if (!isStrippableMetadataMarker(marker)) {
      keptSlices.push(jpegBytes.subarray(markerStart, segmentEnd));
    }
    offset = segmentEnd;
  }

  if (!sawEoi) {
    throw new Error('Invalid JPEG image: missing EOI marker (0xFFD9).');
  }

  let totalBytes = 0;
  for (const slice of keptSlices) {
    totalBytes += slice.length;
  }

  const result = new Uint8Array(totalBytes);
  let writeOffset = 0;
  for (const slice of keptSlices) {
    result.set(slice, writeOffset);
    writeOffset += slice.length;
  }
  return result;
}

/**
 * Inspects an entire JPEG stream (including progressive scans and post-EOI bytes)
 * to confirm no APP1..APP15 (EXIF/GPS/XMP), COM segments, or trailing post-EOI payloads remain.
 */
export function containsExifOrGpsSegment(jpegBytes: Uint8Array): boolean {
  if (
    jpegBytes.length < 4 ||
    byteAt(jpegBytes, 0) !== 0xff ||
    byteAt(jpegBytes, 1) !== 0xd8
  ) {
    return false;
  }

  let offset = 2;
  while (offset < jpegBytes.length) {
    if (byteAt(jpegBytes, offset) !== 0xff) {
      return false;
    }
    while (offset < jpegBytes.length && byteAt(jpegBytes, offset) === 0xff) {
      offset += 1;
    }
    if (offset >= jpegBytes.length) {
      return false;
    }

    const marker = byteAt(jpegBytes, offset);
    offset += 1;

    if (marker === 0x00) {
      return false;
    }

    if (marker === 0xd9) {
      // Any trailing payload appended after EOI (e.g. Motion Photo / XMP trailer) counts as unstripped metadata.
      return offset < jpegBytes.length;
    }

    if (isStandaloneMarker(marker)) {
      continue;
    }

    if (isStrippableMetadataMarker(marker)) {
      return true;
    }

    if (offset + 1 >= jpegBytes.length) {
      return false;
    }
    const segLength = (byteAt(jpegBytes, offset) << 8) | byteAt(jpegBytes, offset + 1);
    if (segLength < 2 || offset + segLength > jpegBytes.length) {
      return false;
    }

    const segmentEnd = offset + segLength;
    if (marker === 0xda) {
      try {
        offset = findNextMarkerAfterEntropyScan(jpegBytes, segmentEnd);
      } catch {
        return false;
      }
      continue;
    }

    offset = segmentEnd;
  }

  return false;
}
