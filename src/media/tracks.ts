/**
 * Finds the track list of an MP4, MOV or WebM file while the file streams past.
 *
 * The list may sit anywhere, and in an MP4 it is often the last thing in the file. So the
 * structure is walked instead of kept: containers that lead to the tracks are entered,
 * everything else is counted past, and never more than `MAX_FIELD_BYTES` are held.
 */
export interface Tracks {
  /** False when the file has no track list, or is not such a container. */
  found: boolean;
  picture: boolean;
  sound: boolean;
  width: number;
  height: number;
  durationMs: number;
}

export interface TrackReader {
  /** Takes the next bytes of the file, from its first byte on. */
  push(chunk: Buffer): void;
  tracks: Tracks;
}

const MAX_FIELD_BYTES = 128;
const EBML = 0x1a45dfa3;
const ISO_CONTAINERS = new Set(['moov', 'trak', 'mdia']);
const ISO_FIELDS = new Set(['mvhd', 'tkhd', 'hdlr']);
const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const TRACK_TYPE = 0x83;

/** What to do after the bytes asked for arrived: ask for more of them, or be done with them and skip some. */
type Step = { need: number } | { skip: number };

export function createTrackReader(): TrackReader {
  const tracks: Tracks = { found: false, picture: false, sound: false, width: 0, height: 0, durationMs: 0 };
  let position = 0;
  let skip = 0;
  let need = 8;
  let held: Buffer = Buffer.alloc(0);
  /** The containers entered and not left yet, each with the position where it ends. */
  const open: { id: string | number; end: number }[] = [];
  /** The field being read, once its header has been. */
  let field: { id: string; size: number } | undefined;
  let step: (bytes: Buffer) => Step | null = (bytes) => {
    if (bytes.toString('latin1', 4, 8) === 'ftyp') step = iso;
    else if (bytes.readUInt32BE(0) === EBML) step = ebml;
    else return null;
    return step(bytes);
  };

  /** Goes into a container whose header is `header` bytes long, or past it. */
  const enter = (id: string | number, header: number, size: number): Step => {
    open.push({ id, end: position + header + size });
    return { skip: 0 };
  };

  const iso = (bytes: Buffer): Step | null => {
    if (field) {
      const { id, size } = field;
      field = undefined;
      readField(id, bytes, size);
      return { skip: size - bytes.length };
    }
    const id = bytes.toString('latin1', 4, 8);
    let size = bytes.readUInt32BE(0);
    let header = 8;
    if (size === 1) {
      if (bytes.length < 16) return { need: 16 };
      size = Number(bytes.readBigUInt64BE(8));
      header = 16;
    }
    // Size 0 means "to the end of the file". Anything else shorter than its own header is damage.
    size = size === 0 ? Number.MAX_SAFE_INTEGER : size - header;
    if (size < 0) return null;
    if (id === 'trak' || id === 'cmov') tracks.found = true;
    if (ISO_CONTAINERS.has(id)) return enter(id, header, size);
    if (!ISO_FIELDS.has(id) || size < 12) return { skip: size };
    field = { id, size };
    return { skip: 0 };
  };

  const readField = (id: string, bytes: Buffer, size: number): void => {
    if (id === 'hdlr') {
      const kind = bytes.toString('latin1', 8, 12);
      if (kind === 'vide') tracks.picture = true;
      if (kind === 'soun') tracks.sound = true;
    } else if (id === 'tkhd') {
      if (size !== bytes.length || tracks.width > 0) return;
      tracks.width = bytes.readUInt32BE(size - 8) >>> 16;
      tracks.height = bytes.readUInt32BE(size - 4) >>> 16;
    } else {
      const long = bytes[0] === 1;
      if (bytes.length < (long ? 32 : 20)) return;
      const timescale = bytes.readUInt32BE(long ? 20 : 12);
      const duration = long ? Number(bytes.readBigUInt64BE(24)) : bytes.readUInt32BE(16);
      if (timescale > 0 && duration < 0xffffffff) tracks.durationMs = Math.round((duration / timescale) * 1000);
    }
  };

  const ebml = (bytes: Buffer): Step | null => {
    const idLength = Math.clz32(bytes[0] ?? 0) - 23;
    if (idLength > 4) return null;
    if (bytes.length <= idLength) return { need: idLength + 1 };
    const sizeByte = bytes[idLength] ?? 0;
    const sizeLength = Math.clz32(sizeByte) - 23;
    if (sizeLength > 8) return null;
    const header = idLength + sizeLength;
    if (bytes.length < header) return { need: header };
    const id = bytes.readUIntBE(0, idLength);
    let size = sizeByte & (0xff >> sizeLength);
    let unknown = size === 0xff >> sizeLength;
    for (const byte of bytes.subarray(idLength + 1, header)) {
      size = size * 256 + byte;
      unknown &&= byte === 0xff;
    }
    if (id === TRACK_ENTRY && open.at(-1)?.id === TRACKS) tracks.found = true;
    if (id === TRACK_TYPE && open.at(-1)?.id === TRACK_ENTRY && size === 1) {
      if (bytes.length < header + 1) return { need: header + 1 };
      if (bytes[header] === 1) tracks.picture = true;
      if (bytes[header] === 2) tracks.sound = true;
      return { skip: 0 };
    }
    if (id === SEGMENT || id === TRACKS || (id === TRACK_ENTRY && open.at(-1)?.id === TRACKS)) return enter(id, header, unknown ? Number.MAX_SAFE_INTEGER : size);
    // A live recording does not know the size of its clusters: their contents are walked like the rest.
    // (The very first element arrives with a few bytes of its contents.)
    return { skip: unknown ? 0 : Math.max(header + size - bytes.length, 0) };
  };

  /** How many bytes to read next: a field that was announced, or the start of a header. */
  const nextNeed = (): number => {
    if (field) return Math.min(field.size, MAX_FIELD_BYTES);
    while (open.length > 0 && position >= (open.at(-1)?.end ?? 0)) open.pop();
    if (step === ebml) return 1;
    const left = (open.at(-1)?.end ?? Number.MAX_SAFE_INTEGER) - position;
    // Too little left in this container for another header: padding.
    if (left < 8) skip = left;
    return 8;
  };

  let done = false;
  const push = (chunk: Buffer): void => {
    let at = 0;
    while (!done && at < chunk.length) {
      if (skip > 0) {
        const passed = Math.min(skip, chunk.length - at);
        skip -= passed;
        at += passed;
        position += passed;
        if (skip > 0) return;
        need = nextNeed();
        continue;
      }
      const taken = chunk.subarray(at, at + need - held.length);
      at += taken.length;
      held = held.length === 0 ? taken : Buffer.concat([held, taken]);
      if (held.length < need) {
        held = Buffer.from(held);
        return;
      }
      const next = step(held);
      if (next === null) {
        done = true;
      } else if ('need' in next) {
        need = next.need;
      } else {
        position += held.length;
        held = Buffer.alloc(0);
        skip = next.skip;
        if (skip === 0) need = nextNeed();
      }
    }
  };
  return { push, tracks };
}
