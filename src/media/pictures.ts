import { finished } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import type { Readable } from 'node:stream';
import type pg from 'pg';
import sharp from 'sharp';
import type { OutputInfo, Sharp } from 'sharp';
import { inWorkspace } from '../db/tx.ts';
import { turnIn } from '../library/store.ts';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import { OperationError } from '../ops/errors.ts';
import { fromStorage } from './routes.ts';
import { sniff } from './sniff.ts';
import { pictureName, PICTURE_SIZES } from './store.ts';
import type { MediaStore, PictureSize } from './store.ts';

/**
 * The three sizes of every picture (decision 0023), made once and kept beside the original.
 *
 * One function makes them, for two callers: `soon` after a file has arrived, without anybody waiting,
 * and `now` when somebody asks for a size that is not there yet. What cannot be made is marked `none`
 * and not tried again; a storage or a database that fails marks nothing.
 */
export const LONGEST_SIDE: Record<PictureSize, number> = { tiny: 96, small: 480, large: 1600 };

/** Pictures built to hurt are small files that unpack into something huge. The largest camera of a phone takes 108 million. */
const MAX_PIXELS = 110_000_000;
/** A picture is held in memory while it is read. */
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_SECONDS = 30;
const AT_A_TIME = 2;
/** How long a request waits for the making. */
const WAIT_MS = 10_000;
/** Longer than any making can take, so that whatever is there of a deleted file by then is left over. */
const SETTLED = '1 hour';
const MAX_MAKING_MS = 15 * 60_000;

/** `not_yet` is a video without a still. `gone` is a file that is not there, or not any more. */
export type PictureState = 'made' | 'none' | 'not_yet' | 'gone';

export interface Drawn {
  sizes: Record<PictureSize, Buffer>;
  /** 0xRRGGBB */
  colour: number | null;
  hue: number | null;
  /** Of the original, as it is seen. */
  width: number;
  height: number;
}

// Every picture is drawn once, so what sharp would keep for a second time only takes memory.
sharp.cache(false);

interface Raw { data: Buffer; info: OutputInfo }

/** The three sizes of a picture, or null when it is not one, is damaged, or asks for too much. */
export async function draw(input: Buffer, maxPixels = MAX_PIXELS): Promise<Drawn | null> {
  // The first bytes decide which decoder is used, so only the three formats we take ever reach one.
  if (sniff(input)?.mediaType !== 'image') return null;
  try {
    const source = sharp(input, { limitInputPixels: maxPixels, failOn: 'truncated' });
    const { width, height } = (await source.metadata()).autoOrient;
    const fit = (of: Sharp, size: PictureSize): Sharp => of.resize({ width: LONGEST_SIDE[size], height: LONGEST_SIDE[size], fit: 'inside', withoutEnlargement: true });
    // Unpacked once. The smaller ones come from the largest, which is much less work and looks the same.
    const large: Raw = await fit(source.autoOrient(), 'large').toColourspace('srgb').timeout({ seconds: MAX_SECONDS }).raw().toBuffer({ resolveWithObject: true });
    const again = (size: PictureSize): Sharp => fit(sharp(large.data, { raw: large.info }), size);
    const sizes = {} as Drawn['sizes'];
    for (const size of PICTURE_SIZES) sizes[size] = await again(size).webp().toBuffer();
    return { sizes, ...colourOf(await again('tiny').raw().toBuffer({ resolveWithObject: true })), width, height };
  } catch (error) {
    // Too little memory says nothing about the picture.
    if (error instanceof Error && error.message.includes('out of memory')) throw error;
    return null;
  }
}

const HUES = 36;
/** Skin lies here. Counted in full, every group of people would be orange. */
const SKIN_ENDS = 40;
const SKIN_COUNTS = 0.2;
/** Below this mean of the squared vividness a picture is grey to the eye. */
const GREY = 0.001;

/** The average colour, and the hue that the vivid parts of a picture have most of. */
export function colourOf({ data, info: { channels } }: { data: Buffer; info: { channels: number } }): { colour: number | null; hue: number | null } {
  const sum = [0, 0, 0];
  let seen = 0;
  let vivid = 0;
  const bins = Array.from({ length: HUES }, () => 0);
  for (let at = 0; at < data.length; at += channels) {
    const grey = data[at] ?? 0;
    const rgb = channels < 3 ? [grey, grey, grey] : [grey, data[at + 1] ?? 0, data[at + 2] ?? 0];
    const [red = 0, green = 0, blue = 0] = rgb;
    const alpha = channels % 2 === 0 ? (data[at + channels - 1] ?? 0) / 255 : 1;
    seen += alpha;
    rgb.forEach((value, index) => { sum[index] = (sum[index] ?? 0) + value * alpha; });
    const most = Math.max(red, green, blue);
    const range = most - Math.min(red, green, blue);
    if (range === 0) continue;
    const turn = most === red ? (green - blue) / range : most === green ? (blue - red) / range + 2 : (red - green) / range + 4;
    const hue = (turn * 60 + 360) % 360;
    const weight = (range / 255) ** 2 * alpha;
    vivid += weight;
    const bin = Math.floor((hue / 360) * HUES) % HUES;
    bins[bin] = (bins[bin] ?? 0) + weight * (hue <= SKIN_ENDS ? SKIN_COUNTS : 1);
  }
  if (seen === 0) return { colour: null, hue: null };
  const colour = sum.reduce((all, value) => all * 256 + Math.round(value / seen), 0);
  if (vivid / seen < GREY) return { colour, hue: null };
  // The neighbours count with a bin, and place the answer between them, so that a hue on a border is not split in two.
  const near = (bin: number): number[] => [-1, 0, 1].map((step) => bins[(bin + step + HUES) % HUES] ?? 0);
  const total = (bin: number): number => near(bin).reduce((all, value) => all + value, 0);
  const best = bins.reduce((found, _, bin) => (total(bin) > total(found) ? bin : found), 0);
  const [before = 0, , after = 0] = near(best);
  return { colour, hue: Math.round((best + 0.5 + (after - before) / total(best)) * (360 / HUES) + 360) % 360 };
}

/** Nothing failed: whoever asked has to come again, because others are being made or the service is closing. */
export class NotNow extends OperationError {
  constructor() {
    super('service_unavailable');
  }
}

export interface Pictures {
  /** Makes them when there is time. Nobody waits for it, and a failure leaves them for whoever asks first. */
  soon(workspaceId: string, mediaId: string): void;
  /**
   * Makes them before everything that nobody waits for. Rejects with `service_unavailable` when it takes too long,
   * and with `unsupported_file_type` when `still`, one frame of a video, is no picture.
   */
  now(workspaceId: string, mediaId: string, still?: Buffer): Promise<PictureState>;
  /** One size, or null when the storage has lost it. */
  read(workspaceId: string, mediaId: string, size: PictureSize): Promise<Buffer | null>;
  /** After `read` found nothing: an image is made again, a video waits for a new still. */
  restore(workspaceId: string, mediaId: string): Promise<PictureState>;
  /** Starts nothing any more, and gives what has begun this long to end. */
  close(withinMs: number): Promise<void>;
}

export interface PicturesOptions {
  pool: pg.Pool;
  store: MediaStore;
  logger: Logger;
  waitMs?: number;
}

interface Job { key: string; wanted: boolean; givenUp?: boolean; start: () => Promise<void>; done: Promise<PictureState> }

async function bytesOf(body: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export function createPictures({ pool, store, logger, waitMs = WAIT_MS }: PicturesOptions): Pictures {
  /** Waiting or being made. Whoever asks for the same file meanwhile gets the same answer. */
  const jobs = new Map<string, Job>();
  const waiting: Job[] = [];
  const making = new Set<Promise<void>>();
  let closed = false;

  const write = async (workspaceId: string, mediaId: string, sizes: Drawn['sizes']): Promise<void> => {
    await Promise.all(PICTURE_SIZES.map(async (size) => {
      const file = await store.begin(workspaceId, pictureName(mediaId, size));
      try {
        file.writable.end(sizes[size]);
        await finished(file.writable);
        await file.commit();
      } catch (error) {
        await file.abort();
        throw error;
      }
    }));
  };

  const make = async (workspaceId: string, mediaId: string, still: Buffer | undefined): Promise<PictureState> => {
    const began = Date.now();
    const find = async () => (await inWorkspace(pool, workspaceId, (tx) => tx.query<{ media_type: string; size_bytes: string; picture: 'made' | 'none' | 'not_yet' }>(
      // Joined to its workspace, which nobody sees any more once it is being deleted: nothing is made for that one.
      `SELECT m.media_type, m.size_bytes, m.picture FROM model_me.media m JOIN model_me.workspaces w ON w.id = m.workspace_id WHERE m.id = $1 AND m.status = 'ready'`,
      [mediaId],
    ))).rows[0];
    const file = await find();
    if (!file) return 'gone';
    if (file.picture !== 'not_yet') return file.picture;
    const isVideo = file.media_type === 'video';
    if (isVideo && !still) return 'not_yet';
    let drawn: Drawn | null = null;
    if (still && isVideo) {
      drawn = await draw(still);
      // One bad frame says nothing about the video.
      if (!drawn) throw new OperationError('unsupported_file_type');
    } else if (file.media_type === 'image' && Number(file.size_bytes) <= MAX_BYTES) {
      try {
        drawn = await draw(await fromStorage(store.read(workspaceId, mediaId).then(bytesOf)));
      } catch (error) {
        // Deleted while it was being read.
        if (!(await find())) return 'gone';
        throw error;
      }
    }
    if (Date.now() - began > MAX_MAKING_MS) throw new ClassifiedError('storage_timeout');
    if (drawn) await fromStorage(write(workspaceId, mediaId, drawn.sizes));
    const marked = await inWorkspace(pool, workspaceId, async (tx) => {
      // The look of every write. A workspace that is being deleted meanwhile keeps its file until the removal log has it, and the
      // closing takes the small ones along: they lie under names made from that of the file.
      if (!(await turnIn(tx)) && (await tx.query('SELECT 1 FROM model_me.media WHERE id = $1', [mediaId])).rowCount !== 0) return 'leave';
      return (await tx.query(
      // The size of a photo is right from here on, whatever was read of it when it arrived. Of a video it is only known whether it stands or lies.
      `UPDATE model_me.media m SET picture = $2, colour = $3, hue = $4,
              width = CASE WHEN $7 THEN CASE WHEN turned THEN m.height ELSE m.width END ELSE COALESCE($5, m.width) END,
              height = CASE WHEN $7 THEN CASE WHEN turned THEN m.width ELSE m.height END ELSE COALESCE($6, m.height) END
         FROM (SELECT id, COALESCE((width - height)::bigint * ($5::int - $6::int) < 0, false) AS turned FROM model_me.media WHERE id = $1) was
        WHERE m.id = was.id AND m.status = 'ready'`,
      [mediaId, drawn ? 'made' : 'none', drawn?.colour ?? null, drawn?.hue ?? null, drawn?.width ?? null, drawn?.height ?? null, isVideo],
      )).rowCount;
    });
    if (marked === 'leave') return 'gone';
    if (marked === 1) return drawn ? 'made' : 'none';
    // Deleted while they were being made. If this fails or never runs, the sweep finds them (V0016).
    await fromStorage(store.remove(workspaceId, mediaId));
    return 'gone';
  };

  const next = (): void => {
    while (!closed && making.size < AT_A_TIME && waiting.length > 0) {
      const wanted = waiting.findIndex((job) => job.wanted);
      const [job] = waiting.splice(Math.max(wanted, 0), 1);
      if (!job) return;
      const work = job.start().finally(() => {
        making.delete(work);
        jobs.delete(job.key);
        next();
      });
      making.add(work);
    }
  };

  const queue = (workspaceId: string, mediaId: string, wanted: boolean, still?: Buffer): Job => {
    const key = `${workspaceId}/${mediaId}`;
    const there = jobs.get(key);
    if (there) {
      there.wanted ||= wanted;
      return there;
    }
    const { promise: done, resolve, reject } = Promise.withResolvers<PictureState>();
    // Whoever waits hears of it. Without them it must not end the process.
    done.catch(() => undefined);
    const job: Job = { key, wanted, done, start: () => make(workspaceId, mediaId, still).then(resolve, reject) };
    jobs.set(key, job);
    waiting.push(job);
    next();
    return job;
  };

  const now: Pictures['now'] = async (workspaceId, mediaId, still) => {
    if (closed) throw new NotNow();
    const job = queue(workspaceId, mediaId, true, still);
    let timer: NodeJS.Timeout | undefined;
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        logger.warn('pictures.busy', { count: jobs.size });
        reject(new NotNow());
        if (job.givenUp) return;
        job.givenUp = true;
        // A storage can take longer to fail than anybody waits, and then nobody else would say so.
        job.done.catch((error: unknown) => {
          if (!closed && !(error instanceof OperationError && error.code === 'unsupported_file_type')) logger.error('pictures.failed', { ...diagnose(error) }, error);
        });
      }, waitMs);
    });
    try {
      return await Promise.race([job.done, tooLong]);
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    soon: (workspaceId, mediaId) => {
      if (closed) return;
      queue(workspaceId, mediaId, false).done.catch((error: unknown) => { logger.warn('pictures.not_made', { ...diagnose(error) }); });
    },
    now,
    read: async (workspaceId, mediaId, size) => {
      try {
        return await fromStorage(store.read(workspaceId, pictureName(mediaId, size)).then(bytesOf));
      } catch (error) {
        if (diagnose(error).reason === 'stored_file_missing') return null;
        throw error;
      }
    },
    restore: async (workspaceId, mediaId) => {
      await inWorkspace(pool, workspaceId, (tx) => tx.query(`UPDATE model_me.media SET picture = 'not_yet' WHERE id = $1 AND picture = 'made'`, [mediaId]));
      return now(workspaceId, mediaId);
    },
    close: async (withinMs) => {
      closed = true;
      await Promise.race([Promise.all(making), wait(withinMs, undefined, { ref: false })]);
    },
  };
}

/** Deletes what is left of the small pictures of files that are gone (V0016). */
export async function sweepPictures(pool: pg.Pool, store: MediaStore): Promise<void> {
  const due = await pool.query<{ workspace_id: string; media_id: string }>(
    `SELECT workspace_id, media_id FROM model_me.picture_cleanup WHERE gone_at < now() - interval '${SETTLED}' ORDER BY gone_at LIMIT 500`,
  );
  for (const { workspace_id: workspaceId, media_id: mediaId } of due.rows) {
    await store.remove(workspaceId, mediaId);
    await pool.query('DELETE FROM model_me.picture_cleanup WHERE workspace_id = $1 AND media_id = $2', [workspaceId, mediaId]);
  }
}
