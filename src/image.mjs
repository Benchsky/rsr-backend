import { HttpError } from './validation.mjs';

/**
 * Decode + verify an uploaded image and strip metadata segments/chunks
 * before anything is sent to the vision provider.
 *
 * Privacy contract: the image exists only in memory for the duration of the
 * request. It is never written to disk, never logged, and the client file
 * name is never forwarded. JPEG APP1 (EXIF/XMP) segments and PNG
 * eXIf/tEXt/iTXt/zTXt chunks are removed here.
 */
export function decodeAndStripImage(imageBase64, mimeType, maxImageBytes) {
  const compact = imageBase64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new HttpError(400, 'invalid_image', 'imageBase64 is not valid base64.');
  }
  // Reject oversized payloads before allocating the decoded buffer.
  const approxBytes = Math.floor((compact.length * 3) / 4);
  if (approxBytes > maxImageBytes + 1024) {
    throw new HttpError(413, 'image_too_large',
      `Image exceeds the ${maxImageBytes}-byte limit. Please use a smaller image.`);
  }
  const buffer = Buffer.from(compact, 'base64');
  if (buffer.length === 0) throw new HttpError(400, 'invalid_image', 'Image is empty.');
  if (buffer.length > maxImageBytes) {
    throw new HttpError(413, 'image_too_large',
      `Image exceeds the ${maxImageBytes}-byte limit. Please use a smaller image.`);
  }
  if (mimeType === 'image/jpeg') return stripJpegMetadata(buffer);
  if (mimeType === 'image/png') return stripPngMetadata(buffer);
  throw new HttpError(400, 'unsupported_image_type', 'Only image/jpeg and image/png are supported.');
}

function stripJpegMetadata(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    throw new HttpError(400, 'invalid_image', 'File does not look like a JPEG image.');
  }
  const parts = [buffer.subarray(0, 2)]; // SOI
  let offset = 2;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) {
      throw new HttpError(400, 'invalid_image', 'Malformed JPEG structure.');
    }
    let marker = buffer[offset + 1];
    // Skip padding 0xFF bytes.
    let markerStart = offset;
    while (marker === 0xff && offset + 2 < buffer.length) {
      offset += 1;
      marker = buffer[offset + 1];
      markerStart = offset;
    }
    if (marker === 0xda) { // SOS: compressed data follows to EOF; keep as-is.
      parts.push(buffer.subarray(markerStart));
      return Buffer.concat(parts);
    }
    if (marker === 0xd9) { // EOI
      parts.push(buffer.subarray(markerStart, markerStart + 2));
      return Buffer.concat(parts);
    }
    if (offset + 4 > buffer.length) throw new HttpError(400, 'invalid_image', 'Truncated JPEG segment.');
    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (segmentLength < 2 || offset + 2 + segmentLength > buffer.length) {
      throw new HttpError(400, 'invalid_image', 'Truncated JPEG segment.');
    }
    const segmentEnd = offset + 2 + segmentLength;
    const isApp1 = marker === 0xe1; // EXIF / XMP
    const isComment = marker === 0xfe;
    if (!isApp1 && !isComment) parts.push(buffer.subarray(markerStart, segmentEnd));
    offset = segmentEnd;
  }
  throw new HttpError(400, 'invalid_image', 'JPEG has no image data (missing SOS/EOI).');
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_DROP_CHUNKS = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt']);

function stripPngMetadata(buffer) {
  if (buffer.length < PNG_SIGNATURE.length || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new HttpError(400, 'invalid_image', 'File does not look like a PNG image.');
  }
  const parts = [PNG_SIGNATURE];
  let offset = 8;
  let sawIhdr = false;
  let sawIdat = false;
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) throw new HttpError(400, 'invalid_image', 'Truncated PNG chunk.');
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const chunkEnd = offset + 12 + length; // length + type + data + CRC
    if (chunkEnd > buffer.length) throw new HttpError(400, 'invalid_image', 'Truncated PNG chunk.');
    if (type === 'IHDR') sawIhdr = true;
    if (type === 'IDAT') sawIdat = true;
    if (!PNG_DROP_CHUNKS.has(type)) parts.push(buffer.subarray(offset, chunkEnd));
    offset = chunkEnd;
    if (type === 'IEND') {
      if (!sawIhdr || !sawIdat) throw new HttpError(400, 'invalid_image', 'PNG is missing image data.');
      return Buffer.concat(parts);
    }
  }
  throw new HttpError(400, 'invalid_image', 'PNG has no IEND chunk.');
}
