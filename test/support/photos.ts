import sharp from 'sharp';

/** Pictures made for the tests, so that every pixel is known. */
export const RED = '#d01010';
export const BLUE = '#1030d0';

/** Upright, 300 by 400, with one red corner at the top left and blue everywhere else. */
export const upright = (width = 300, height = 400): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background: BLUE } })
    .composite([{ input: { create: { width: Math.round(width / 3), height: Math.round(height / 4), channels: 3, background: RED } }, left: 0, top: 0 }])
    .png().toBuffer();

/** The same photo as a camera stores it that was held in one of the eight ways: other pixels, and a note how to turn them. */
export async function held(orientation: number, photo?: Buffer): Promise<Buffer> {
  const turned = async (input: Buffer, angle: number): Promise<Buffer> => sharp(input).rotate(angle).png().toBuffer();
  const seen = photo ?? (await upright());
  const stored = await [
    () => seen,
    () => sharp(seen).flop().toBuffer(),
    () => turned(seen, 180),
    () => sharp(seen).flip().toBuffer(),
    async () => sharp(await turned(seen, 90)).flop().toBuffer(),
    () => turned(seen, 270),
    async () => sharp(await turned(seen, 90)).flip().toBuffer(),
    () => turned(seen, 90),
  ][orientation - 1]?.();
  return sharp(stored).withMetadata({ orientation }).jpeg({ quality: 95 }).toBuffer();
}

/** Noise under a gradient: about as hard to pack as a photo from a phone. `seed` makes each one different. */
export async function photo(width: number, height: number, seed = 0): Promise<Buffer> {
  const grain = await sharp({ create: { width: 500, height: 500, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 30 } } }).png().toBuffer();
  return sharp(grain).resize(width, height, { fit: 'fill' }).modulate({ hue: seed }).jpeg({ quality: 90 }).toBuffer();
}

/** The colour at a place given in parts of the width and the height. */
export async function colourAt(picture: Buffer, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(picture).raw().toBuffer({ resolveWithObject: true });
  const at = (Math.floor(y * info.height) * info.width + Math.floor(x * info.width)) * info.channels;
  return [...data.subarray(at, at + info.channels)];
}
