import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { colourOf, draw } from '../../src/media/pictures.ts';
import type { Drawn } from '../../src/media/pictures.ts';
import { measure, sniff } from '../../src/media/sniff.ts';
import { createTrackReader } from '../../src/media/tracks.ts';
import { BLUE, colourAt, held, RED, upright } from '../support/photos.ts';

const drawn = async (input: Buffer): Promise<Drawn> => (await draw(input)) ?? assert.fail('it could not be made');
const near = (seen: number[], wanted: string | number, within = 12): void => {
  const value = typeof wanted === 'string' ? Number.parseInt(wanted.slice(1), 16) : wanted;
  const rgb = [value >> 16, (value >> 8) & 255, value & 255];
  assert.ok(rgb.every((part, index) => Math.abs(part - (seen[index] ?? -999)) <= within), `${seen.join(',')} is not ${rgb.join(',')}`);
};
const parts = (colour: number | null): number[] => (colour === null ? [] : [colour >> 16, (colour >> 8) & 255, colour & 255]);
const solid = (width: number, height: number, background: string) => sharp({ create: { width, height, channels: 3, background } });
const shapes = async ({ sizes }: Drawn): Promise<string[]> =>
  Promise.all(Object.values(sizes).map(async (bytes) => { const { width, height, format } = await sharp(bytes).metadata(); return `${format} ${String(width)}x${String(height)}`; }));

test('a photo held in each of the eight ways is measured as it is seen and comes out upright', async () => {
  for (let orientation = 1; orientation <= 8; orientation += 1) {
    const file = await held(orientation);
    const measured = measure(file, sniff(file) ?? assert.fail(), createTrackReader().tracks, file.length);
    assert.deepEqual([measured.width, measured.height], [300, 400], `measured, orientation ${String(orientation)}`);
    const result = await drawn(file);
    assert.deepEqual([result.width, result.height], [300, 400], `drawn, orientation ${String(orientation)}`);
    assert.deepEqual(await shapes(result), ['webp 72x96', 'webp 300x400', 'webp 300x400']);
    near(await colourAt(result.sizes.large, 0.1, 0.1), RED);
    for (const [x, y] of [[0.9, 0.1], [0.1, 0.9], [0.9, 0.9]] as const) near(await colourAt(result.sizes.large, x, y), BLUE);
    assert.equal((await sharp(result.sizes.large).metadata()).orientation, undefined, 'nothing is left to turn');
  }
});

test('the note of a camera is read in either byte order, and a damaged one is no reason to lose the size', () => {
  const jpeg = (exif: Buffer): Buffer => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(exif.length + 2);
    return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), length, exif, Buffer.from('ffc0001108006400c8030122000211010311010000000000', 'hex')]);
  };
  const size = (exif: Buffer): unknown[] => {
    const { width, height } = measure(jpeg(exif), { mediaType: 'image', format: 'jpeg' }, createTrackReader().tracks, 0);
    return [width, height];
  };
  const note = (hex: string): Buffer => Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.from(hex, 'hex')]);
  assert.deepEqual(size(note('49492a0008000000010012010300010000000600000000000000')), [100, 200], 'little end first');
  assert.deepEqual(size(note('4d4d002a00000008000101120003000000010006000000000000')), [100, 200], 'big end first');
  assert.deepEqual(size(note('4d4d002a00000008000101120003000000010003000000000000')), [200, 100], 'upside down is not on its side');
  assert.deepEqual(size(note('4d4d002affffff08000101120003')), [200, 100], 'points outside');
  assert.deepEqual(size(note('')), [200, 100]);
  assert.deepEqual(size(Buffer.from('http://ns.adobe.com/xap/1.0/\0')), [200, 100], 'another kind of note');
});

test('every size fits its square, keeps the shape and is never enlarged', async () => {
  assert.deepEqual(await shapes(await drawn(await solid(3000, 1000, BLUE).jpeg().toBuffer())), ['webp 96x32', 'webp 480x160', 'webp 1600x533']);
  assert.deepEqual(await shapes(await drawn(await solid(50, 30, BLUE).png().toBuffer())), ['webp 50x30', 'webp 50x30', 'webp 50x30']);
  assert.deepEqual(await shapes(await drawn(await solid(4000, 1, BLUE).png().toBuffer())), ['webp 96x1', 'webp 480x1', 'webp 1600x1']);
});

test('what is transparent stays so, and does not count in the colour', async () => {
  const file = await sharp({ create: { width: 200, height: 200, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: { create: { width: 100, height: 200, channels: 3, background: RED } }, left: 0, top: 0 }]).png().toBuffer();
  const result = await drawn(file);
  for (const picture of Object.values(result.sizes)) {
    assert.equal((await colourAt(picture, 0.95, 0.5))[3], 0);
    assert.equal((await colourAt(picture, 0.05, 0.5))[3], 255);
  }
  near(parts(result.colour), RED);
  const empty = await drawn(await sharp({ create: { width: 20, height: 20, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer());
  assert.deepEqual([empty.colour, empty.hue], [null, null]);
});

test('colours of a wide-gamut phone, of print and of a grey, a deep or an animated picture come out in sRGB', async () => {
  const wide = await solid(200, 200, '#c83232').withIccProfile('p3').png().toBuffer();
  // Without its profile, so that nothing converts it back: the numbers in the file mean something else.
  const [red] = (await sharp(await sharp(wide, { ignoreIcc: true }).png().toBuffer()).stats()).channels;
  assert.ok(Math.abs((red?.mean ?? 200) - 200) > 8);
  near(parts((await drawn(wide)).colour), '#c83232', 4);
  near(await colourAt((await drawn(wide)).sizes.small, 0.5, 0.5), '#c83232', 5);
  near(parts((await drawn(await solid(200, 200, '#c83232').toColourspace('cmyk').jpeg().toBuffer())).colour), '#c83232', 40);
  near(parts((await drawn(await solid(200, 200, '#646464').toColourspace('b-w').jpeg().toBuffer())).colour), '#646464', 3);
  near(parts((await drawn(await solid(200, 200, '#c83232').toColourspace('rgb16').png().toBuffer())).colour), '#c83232', 3);
  const frames = await Promise.all([RED, BLUE].map((colour) => solid(200, 100, colour).png().toBuffer()));
  const animated = await sharp(frames, { join: { animated: true } }).webp({ loop: 0, delay: [100, 100] }).toBuffer();
  const result = await drawn(animated);
  assert.deepEqual([result.width, result.height, (await sharp(animated).metadata()).pages], [200, 100, 2]);
  near(parts(result.colour), RED);
});

test('what is damaged, is something else or unpacks into too much is not made, quickly', async () => {
  const file = await held(1);
  const png = await upright(1000, 1000);
  assert.equal(await draw(file.subarray(0, file.length / 2)), null, 'cut off');
  assert.equal(await draw(png.subarray(0, png.length - 200)), null, 'cut off');
  assert.equal(await draw(Buffer.concat([file.subarray(0, 64), Buffer.alloc(5000, 7)])), null, 'only the start of one');
  assert.equal(await draw(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>')), null);
  assert.equal(await draw(Buffer.from('GIF89a')), null);
  assert.equal(await draw(Buffer.alloc(0)), null);
  const huge = await solid(12_000, 10_000, BLUE).png().toBuffer();
  const started = Date.now();
  assert.equal(await draw(huge), null);
  assert.ok(Date.now() - started < 500, 'its size is enough to know');
});

test('the hue is that of the vivid parts, and skin does not make everything orange', async () => {
  const hue = async (background: string, ...inside: [string, number][]): Promise<number | null> => {
    let left = 0;
    const file = await solid(400, 200, background).composite(inside.map(([colour, width]) => {
      left += width;
      return { input: { create: { width, height: 200, channels: 3 as const, background: colour } }, left: left - width, top: 0 };
    })).png().toBuffer();
    return (await drawn(file)).hue;
  };
  const close = (seen: number | null, wanted: number): void => { assert.ok(seen !== null && Math.abs(((seen - wanted + 540) % 360) - 180) <= 8, `${String(seen)} is not about ${String(wanted)}`); };
  close(await hue('#1030d0'), 230);
  close(await hue('#ff0004'), 0);
  close(await hue('#e01060'), 337);
  assert.equal(await hue('#808080'), null);
  assert.equal(await hue('#807e7d'), null, 'nearly grey');
  close(await hue('#999999', ['#d9a47e', 160], ['#2f8f46', 80]), 134);
  close(await hue('#999999', ['#d9a47e', 200]), 25);
  close(await hue('#e8e8e8', ['#f0c419', 40]), 48);
});

test('a picture of one pixel and channels of every number have a colour', () => {
  assert.deepEqual(colourOf({ data: Buffer.from([255, 0, 0]), info: { channels: 3 } }), { colour: 0xff0000, hue: 5 });
  assert.deepEqual(colourOf({ data: Buffer.from([10, 128]), info: { channels: 2 } }), { colour: 0x0a0a0a, hue: null });
  assert.deepEqual(colourOf({ data: Buffer.from([7]), info: { channels: 1 } }), { colour: 0x070707, hue: null });
});
