/**
 * The picture of a video. The server cannot look into one, a browser that plays it can: it draws one frame and
 * sends it, and the server makes the three sizes from it.
 */
const LONGEST_SIDE = 1600;
/** Every step of a browser that says nothing any more. */
const PATIENCE_MS = 15_000;
/** Below this mean of 0 to 255 a frame counts as black: many videos fade in. */
const DARK = 16;

const next = (video: HTMLVideoElement, event: string, start: () => void) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('silent')), PATIENCE_MS);
    video.addEventListener(event, () => { clearTimeout(timer); resolve(); }, { once: true });
    video.addEventListener('error', () => { clearTimeout(timer); reject(new Error('unplayable')); }, { once: true });
    start();
  });

function draw(video: HTMLVideoElement, longest: number): HTMLCanvasElement {
  const scale = Math.min(1, longest / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function brightness(video: HTMLVideoElement): number {
  const small = draw(video, 32);
  const data = small.getContext('2d')?.getImageData(0, 0, small.width, small.height).data ?? [];
  let sum = 0;
  for (let at = 0; at < data.length; at += 4) sum += data[at] + data[at + 1] + data[at + 2];
  return sum / (data.length * 0.75);
}

const blobOf = (canvas: HTMLCanvasElement, type: string) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.85));

/** A frame a little after the start, not black when that can be helped, at most 1600 pixels each way. Null when this browser cannot play it. */
export async function stillOf(source: File | string): Promise<Blob | null> {
  const video = document.createElement('video');
  const address = typeof source === 'string' ? source : URL.createObjectURL(source);
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  try {
    await next(video, 'loadeddata', () => { video.src = address; });
    if (video.videoWidth === 0) return null;
    // A recording made in a browser does not say how long it is.
    const length = Number.isFinite(video.duration) ? video.duration : 4;
    const places = [Math.min(1, length / 10), length / 4, length / 2, (length * 3) / 4];
    let best = { place: 0, light: -1 };
    let shown = 0;
    const show = async (place: number) => {
      await next(video, 'seeked', () => { video.currentTime = place; });
      shown = place;
    };
    for (const place of places) {
      await show(place);
      const light = brightness(video);
      if (light > best.light) best = { place, light };
      if (light >= DARK) break;
    }
    if (shown !== best.place) await show(best.place);
    const frame = draw(video, LONGEST_SIDE);
    const webp = await blobOf(frame, 'image/webp');
    // Safari cannot write WebP and answers with a PNG.
    return webp?.type === 'image/webp' ? webp : await blobOf(frame, 'image/jpeg');
  } catch {
    return null;
  } finally {
    if (typeof source !== 'string') URL.revokeObjectURL(address);
    // Ends the loading and frees the decoder, of which a browser has few.
    video.removeAttribute('src');
    video.load();
  }
}

export interface Stills {
  want(referenceId: string, source: File | string): void;
}

/** One at a time, and each file once in a visit: a browser that could not play it a minute ago cannot now. */
export function createStills({ workspaceId, onMade }: { workspaceId: string; onMade(referenceId: string): void }): Stills {
  const asked = new Set<string>();
  let last = Promise.resolve();

  async function make(referenceId: string, source: File | string) {
    const still = await stillOf(source);
    if (!still) return;
    const response = await fetch(`/v1/workspaces/${workspaceId}/files/${referenceId}/still`, { method: 'PUT', headers: { 'content-type': still.type }, body: still });
    if (response.ok) onMade(referenceId);
  }

  return {
    want: (referenceId, source) => {
      if (asked.has(referenceId)) return;
      asked.add(referenceId);
      // Without a still the video keeps the place it has. The next visit tries again.
      last = last.then(() => make(referenceId, source)).catch(() => {});
    },
  };
}
