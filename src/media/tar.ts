/**
 * The few lines of the tar format an export needs: plain files, one after the other, in a form that
 * every system unpacks (POSIX ustar).
 */
const BLOCK = 512;
/** What eleven octal digits can say. */
const PLAIN_LIMIT = 8 ** 11;

/** How many bytes a file of this size takes in the archive, header and padding included. */
export const entryBytes = (size: number): number => BLOCK + size + paddingOf(size);
export const paddingOf = (size: number): number => (BLOCK - (size % BLOCK)) % BLOCK;
/** An archive ends with two empty blocks. More of them are allowed, and are ignored. */
export const END_BYTES = 2 * BLOCK;

/** The header of one file. Names are made by this service and are always short and plain. */
export function tarHeader(name: string, size: number, modified: Date): Buffer {
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(name)) throw new Error('not a name for this archive');
  const header = Buffer.alloc(BLOCK);
  const octal = (value: number, offset: number, digits: number): void => { header.write(value.toString(8).padStart(digits, '0'), offset, 'latin1'); };
  header.write(name, 0, 'latin1');
  octal(0o644, 100, 7);
  octal(0, 108, 7);
  octal(0, 116, 7);
  if (size < PLAIN_LIMIT) {
    octal(size, 124, 11);
  } else {
    // Eight gigabytes and more: a marker, then the number itself. GNU tar, bsdtar and Python read it.
    header.writeUInt8(0x80, 124);
    header.writeBigUInt64BE(BigInt(size), 128);
  }
  octal(Math.max(Math.floor(modified.getTime() / 1_000), 0), 136, 11);
  header.write('0', 156, 'latin1');
  header.write('ustar\u000000', 257, 'latin1');
  // The checksum counts itself as eight spaces.
  header.fill(' ', 148, 156);
  octal(header.reduce((sum, byte) => sum + byte, 0), 148, 6);
  header.write('\u0000 ', 154, 'latin1');
  return header;
}
