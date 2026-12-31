import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { settle, sniff } from '../../src/media/sniff.ts';
import { createTrackReader } from '../../src/media/tracks.ts';
import type { Tracks } from '../../src/media/tracks.ts';
import { fixture } from '../support/library.ts';

function read(bytes: Buffer, chunkSize: number): Tracks {
  const reader = createTrackReader();
  for (let offset = 0; offset < bytes.length; offset += chunkSize) reader.push(bytes.subarray(offset, offset + chunkSize));
  return reader.tracks;
}
const judge = (bytes: Buffer, chunkSize = 65_536) => {
  const detected = sniff(bytes.subarray(0, 4096));
  return detected && settle(detected, read(bytes, chunkSize));
};
const box = (type: string, size: number): Buffer => {
  const bytes = Buffer.alloc(size);
  bytes.writeUInt32BE(size, 0);
  bytes.write(type, 4, 'latin1');
  return bytes;
};
/** The same MP4 with 2 MiB between its start and its track list. */
const spread = (bytes: Buffer): Buffer => {
  const ftyp = bytes.readUInt32BE(0);
  return Buffer.concat([bytes.subarray(0, ftyp), box('free', 2 * 1024 * 1024), bytes.subarray(ftyp)]);
};

test('the media type follows the tracks, however the file is cut into chunks and wherever the track list sits', async () => {
  const expected = {
    'clip.mp4': { mediaType: 'video', format: 'mp4' },
    'clip.mov': { mediaType: 'video', format: 'mov' },
    'clip.webm': { mediaType: 'video', format: 'webm' },
    'voice.m4a': { mediaType: 'audio', format: 'm4a' },
    'voice-only.mp4': { mediaType: 'audio', format: 'm4a' },
    'voice-only.mov': { mediaType: 'audio', format: 'm4a' },
    'voice-only.webm': { mediaType: 'audio', format: 'webm' },
  };
  for (const [name, type] of Object.entries(expected)) {
    const bytes = await readFile(fixture(name));
    for (const chunkSize of [1, 7, 1000, 65_536]) assert.deepEqual(judge(bytes, chunkSize), type, `${name} in chunks of ${chunkSize}`);
    if (!name.endsWith('.webm')) {
      assert.deepEqual(judge(spread(bytes)), type, `${name} with its track list far into the file`);
      assert.deepEqual(read(spread(bytes), 65_536), read(bytes, 65_536));
    }
  }
});

test('only a container without a track list is refused, and damage never throws', async () => {
  const clip = await readFile(fixture('clip.mp4'));
  const ftyp = clip.subarray(0, clip.readUInt32BE(0));
  assert.equal(judge(Buffer.concat([ftyp, box('mdat', 100_000)])), null);
  const webm = await readFile(fixture('clip.webm'));
  assert.equal(judge(webm.subarray(0, 60)), null);
  for (const bytes of [clip, webm]) {
    for (let at = 8; at < 600; at += 1) {
      const damaged = Buffer.from(bytes);
      damaged[at] = 0xff - (damaged[at] ?? 0);
      judge(damaged, 512);
    }
  }
});
