import type { Tracks } from './tracks.ts';

/**
 * Recognises a file by its content. A file name or a declared type is never consulted.
 *
 * PROVISIONAL: the list of formats is a starting point, not a product decision.
 */
export type MediaType = 'image' | 'video' | 'audio';
export type MediaFormat = 'jpeg' | 'png' | 'webp' | 'mp4' | 'mov' | 'webm' | 'mp3' | 'wav' | 'm4a';

export interface Detected {
  mediaType: MediaType;
  format: MediaFormat;
}

const CONTENT_TYPES: Record<MediaFormat, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
};

export function contentType({ mediaType, format }: Detected): string {
  return format === 'webm' && mediaType === 'audio' ? 'audio/webm' : CONTENT_TYPES[format];
}

/**
 * What a container really holds, once its track list is known: `detected` says only which
 * kind of container it is. Sound without a picture is audio, whatever the file calls itself.
 * Null when the file is a container without a track list, which nothing can play.
 */
export function settle(detected: Detected, tracks: Tracks): Detected | null {
  const { format } = detected;
  if (format !== 'mp4' && format !== 'mov' && format !== 'webm' && format !== 'm4a') return detected;
  if (!tracks.found) return null;
  if (tracks.picture) return { mediaType: 'video', format: format === 'm4a' ? 'mp4' : format };
  if (tracks.sound) return { mediaType: 'audio', format: format === 'webm' ? 'webm' : 'm4a' };
  return detected;
}

/** How much of the start of a file is kept in memory to recognise and measure it. */
export const HEAD_BYTES = 256 * 1024;
/** Enough bytes to decide the format. A shorter file is judged once it has arrived in full. */
export const SNIFF_BYTES = 4096;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EBML = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const STILL_IMAGE_BRANDS = new Set(['heic', 'heix', 'hevc', 'mif1', 'msf1', 'avif', 'avis']);
const AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ']);

const ascii = (buffer: Buffer, start: number, end: number): string => buffer.toString('latin1', start, end);

function isoBrands(head: Buffer): string[] {
  const size = Math.min(head.readUInt32BE(0), head.length);
  const brands = [ascii(head, 8, 12)];
  for (let offset = 16; offset + 4 <= size; offset += 4) brands.push(ascii(head, offset, offset + 4));
  return brands;
}

export function sniff(head: Buffer): Detected | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { mediaType: 'image', format: 'jpeg' };
  if (head.length >= 24 && head.subarray(0, 8).equals(PNG)) return { mediaType: 'image', format: 'png' };
  if (head.length >= 16 && ascii(head, 0, 4) === 'RIFF') {
    const kind = ascii(head, 8, 12);
    if (kind === 'WEBP') return { mediaType: 'image', format: 'webp' };
    if (kind === 'WAVE') return { mediaType: 'audio', format: 'wav' };
    return null;
  }
  if (head.length >= 12 && ascii(head, 4, 8) === 'ftyp') {
    const brands = isoBrands(head);
    if (brands.some((brand) => STILL_IMAGE_BRANDS.has(brand))) return null;
    if (brands[0] === 'qt  ') return { mediaType: 'video', format: 'mov' };
    if (brands.some((brand) => AUDIO_BRANDS.has(brand))) return { mediaType: 'audio', format: 'm4a' };
    return { mediaType: 'video', format: 'mp4' };
  }
  if (head.length >= 8 && head.subarray(0, 4).equals(EBML)) {
    return head.subarray(0, 64).includes('webm', 0, 'latin1') ? { mediaType: 'video', format: 'webm' } : null;
  }
  if (head.length >= 4 && ascii(head, 0, 3) === 'ID3') return { mediaType: 'audio', format: 'mp3' };
  if (head.length >= 4 && head[0] === 0xff) {
    // An MPEG audio frame header: sync bits, a real version, Layer III, a real bitrate and sample rate.
    const second = head[1] ?? 0;
    const third = head[2] ?? 0;
    const frame = (second & 0xe0) === 0xe0 && ((second >> 3) & 3) !== 1 && ((second >> 1) & 3) === 1 && (third >> 4) !== 15 && (third >> 4) !== 0 && ((third >> 2) & 3) !== 3;
    if (frame) return { mediaType: 'audio', format: 'mp3' };
  }
  return null;
}

export interface Measured {
  width: number | null;
  height: number | null;
  durationMs: number | null;
}

const NOTHING: Measured = { width: null, height: null, durationMs: null };
/** No real picture is a million pixels wide. A header that says so is wrong, so the size is not known. */
const MAX_SIDE = 1_000_000;
const size = (width: number, height: number): Measured =>
  width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE ? { width, height, durationMs: null } : NOTHING;
const duration = (milliseconds: number): number | null => (Number.isSafeInteger(milliseconds) && milliseconds > 0 ? milliseconds : null);

/** Whether a camera's note says that the picture lies on its side: an Exif orientation of 5 to 8 (TIFF 6.0, tag 0x0112). */
function liesOnItsSide(segment: Buffer): boolean {
  if (ascii(segment, 0, 6) !== 'Exif\0\0') return false;
  const tiff = segment.subarray(6);
  const little = ascii(tiff, 0, 2) === 'II';
  const short = (at: number): number => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const first = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let entry = 0; entry < short(first); entry += 1) {
    const at = first + 2 + entry * 12;
    if (short(at) === 0x0112) return short(at + 8) >= 5 && short(at + 8) <= 8;
  }
  return false;
}

/** As it is seen, which for an upright photo from a phone is not as it is stored. */
function jpegSize(head: Buffer): Measured {
  let offset = 2;
  let turned = false;
  while (offset + 9 <= head.length) {
    if (head[offset] !== 0xff) return NOTHING;
    const marker = head[offset + 1] ?? 0;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const [width, height] = [head.readUInt16BE(offset + 7), head.readUInt16BE(offset + 5)];
      return turned ? size(height, width) : size(width, height);
    }
    if (marker === 0xe1) {
      try {
        turned ||= liesOnItsSide(head.subarray(offset + 4, offset + 2 + head.readUInt16BE(offset + 2)));
      } catch {
        // A damaged note says nothing. The size stands elsewhere.
      }
    }
    offset += 2 + head.readUInt16BE(offset + 2);
  }
  return NOTHING;
}

function webpSize(head: Buffer): Measured {
  if (head.length < 30) return NOTHING;
  const chunk = ascii(head, 12, 16);
  if (chunk === 'VP8 ') return size(head.readUInt16LE(26) & 0x3fff, head.readUInt16LE(28) & 0x3fff);
  if (chunk === 'VP8L') {
    const bits = head.readUInt32LE(21);
    return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (chunk === 'VP8X') return size(1 + head.readUIntLE(24, 3), 1 + head.readUIntLE(27, 3));
  return NOTHING;
}

function wavDuration(head: Buffer, totalBytes: number): Measured {
  let offset = 12;
  let byteRate = 0;
  while (offset + 8 <= head.length) {
    const id = ascii(head, offset, offset + 4);
    const length = head.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 20 <= head.length) byteRate = head.readUInt32LE(offset + 16);
    if (id === 'data') {
      if (byteRate <= 0) return NOTHING;
      const audioBytes = Math.min(length, Math.max(totalBytes - offset - 8, 0));
      return { width: null, height: null, durationMs: duration(Math.round((audioBytes / byteRate) * 1000)) };
    }
    offset += 8 + length + (length % 2);
  }
  return NOTHING;
}

/**
 * Dimensions and duration, only where they can be read cheaply from the first bytes or the track list. Null
 * means "not known", never zero. A malformed header yields nulls; it does not fail the upload.
 */
export function measure(head: Buffer, { mediaType, format }: Detected, tracks: Tracks, totalBytes: number): Measured {
  try {
    switch (format) {
      case 'png': return size(head.readUInt32BE(16), head.readUInt32BE(20));
      case 'jpeg': return jpegSize(head);
      case 'webp': return webpSize(head);
      case 'wav': return wavDuration(head, totalBytes);
      case 'mp4':
      case 'mov':
      case 'm4a': return { ...(mediaType === 'video' ? size(tracks.width, tracks.height) : NOTHING), durationMs: duration(tracks.durationMs) };
      default: return NOTHING;
    }
  } catch {
    return NOTHING;
  }
}
