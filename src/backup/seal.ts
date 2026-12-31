import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { ClassifiedError } from '../diagnostics.ts';

/**
 * Encryption of everything that is written to the place of the backups, with Node's own AES-256-GCM.
 *
 *   header   "MMB1", 8 bytes that tell which key was used, 16 random bytes
 *   chunks   1 MiB of content each (the last one less), every one followed by its 16-byte tag
 *
 * Each object has a key of its own, made with HKDF-SHA256 from the operator's key, the random bytes and
 * the object's name. So an object that is put under another name does not open. The nonce of a chunk is
 * its number and whether it is the last, so chunks cannot be reordered, left out or cut off unnoticed.
 */
export type BackupKey = Buffer;
export type Bytes = AsyncIterable<Buffer> | Iterable<Buffer>;

const MAGIC = Buffer.from('MMB1');
const SALT_BYTES = 16;
const KEY_ID_BYTES = 8;
const HEADER_BYTES = MAGIC.length + KEY_ID_BYTES + SALT_BYTES;
const TAG_BYTES = 16;
export const CHUNK_BYTES = 1024 * 1024;

const keyId = (key: BackupKey): Buffer => createHmac('sha256', key).update('model-me backup key id').digest().subarray(0, KEY_ID_BYTES);
const objectKey = (key: BackupKey, salt: Buffer, name: string): Buffer => Buffer.from(hkdfSync('sha256', key, salt, `model-me backup object\0${name}`, 32));

function nonce(index: number, last: boolean): Buffer {
  const bytes = Buffer.alloc(12);
  bytes.writeUInt32BE(index, 7);
  bytes[11] = last ? 1 : 0;
  return bytes;
}

/** How large an object of this many bytes is once it is sealed. */
export const sealedSize = (bytes: number): number => HEADER_BYTES + bytes + TAG_BYTES * Math.max(1, Math.ceil(bytes / CHUNK_BYTES));

/** Regroups bytes into pieces of exactly `size`, and says which piece is the last. There is always a last one, if only an empty one. */
async function* pieces(source: Bytes, size: number): AsyncGenerator<{ piece: Buffer; last: boolean }> {
  let held: Buffer[] = [];
  let length = 0;
  for await (const chunk of source) {
    held.push(chunk);
    length += chunk.length;
    if (length <= size) continue;
    let all = Buffer.concat(held);
    // More than one piece is there, so this one cannot be the last.
    while (all.length > size) {
      yield { piece: all.subarray(0, size), last: false };
      all = all.subarray(size);
    }
    held = [all];
    length = all.length;
  }
  yield { piece: Buffer.concat(held), last: true };
}

export async function* seal(key: BackupKey, name: string, source: Bytes): AsyncGenerator<Buffer> {
  const salt = randomBytes(SALT_BYTES);
  yield Buffer.concat([MAGIC, keyId(key), salt]);
  const own = objectKey(key, salt, name);
  let index = 0;
  for await (const { piece, last } of pieces(source, CHUNK_BYTES)) {
    const cipher = createCipheriv('aes-256-gcm', own, nonce(index, last));
    yield Buffer.concat([cipher.update(piece), cipher.final(), cipher.getAuthTag()]);
    index += 1;
  }
}

/** Gives out only bytes that were checked. Fails with `backup_key_wrong` or `backup_damaged`; what came before a failure must not be used. */
export async function* unseal(key: BackupKey, name: string, source: Bytes): AsyncGenerator<Buffer> {
  const body = afterHeader(source);
  try {
    const first = await body.next();
    const header = first.done === true ? undefined : first.value;
    if (header?.length !== HEADER_BYTES || !header.subarray(0, MAGIC.length).equals(MAGIC)) throw new ClassifiedError('backup_damaged');
    if (!header.subarray(MAGIC.length, MAGIC.length + KEY_ID_BYTES).equals(keyId(key))) throw new ClassifiedError('backup_key_wrong');
    const own = objectKey(key, header.subarray(MAGIC.length + KEY_ID_BYTES), name);
    let index = 0;
    for await (const { piece, last } of pieces(body, CHUNK_BYTES + TAG_BYTES)) {
      if (piece.length < TAG_BYTES) throw new ClassifiedError('backup_damaged');
      const decipher = createDecipheriv('aes-256-gcm', own, nonce(index, last), { authTagLength: TAG_BYTES });
      decipher.setAuthTag(piece.subarray(piece.length - TAG_BYTES));
      let plain: Buffer;
      try {
        plain = Buffer.concat([decipher.update(piece.subarray(0, piece.length - TAG_BYTES)), decipher.final()]);
      } catch {
        throw new ClassifiedError('backup_damaged');
      }
      if (plain.length > 0) yield plain;
      index += 1;
    }
  } finally {
    // Whatever it comes from is closed, also when the head alone was refused.
    await body.return(undefined);
  }
}

/** The header as the first piece, however the bytes arrive, then everything behind it. */
async function* afterHeader(source: Bytes): AsyncGenerator<Buffer> {
  let start: Buffer | undefined = Buffer.alloc(0);
  for await (const chunk of source) {
    if (start === undefined) {
      yield chunk;
      continue;
    }
    start = Buffer.concat([start, chunk]);
    if (start.length < HEADER_BYTES) continue;
    yield start.subarray(0, HEADER_BYTES);
    const rest = start.subarray(HEADER_BYTES);
    start = undefined;
    if (rest.length > 0) yield rest;
  }
  if (start !== undefined) yield start;
}
