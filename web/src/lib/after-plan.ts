/**
 * What becomes of somebody's files after a trial or plan has ended, for the two pages that say it: /plan and /account.
 * Only a managed service has plans, and only where its operator lets files be deleted after one does it say anything here.
 */
export interface AfterPlan {
  keepDays: number;
  files: { state: 'kept' | 'being_deleted' | 'deleted'; at: string } | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export function isAfterPlan(v: unknown): v is AfterPlan {
  if (!isObject(v) || typeof v.keepDays !== 'number' || !Number.isFinite(v.keepDays) || v.keepDays < 0) return false;
  return v.files === null || (isObject(v.files) && ['kept', 'being_deleted', 'deleted'].includes(v.files.state as string) && typeof v.files.at === 'string' && !Number.isNaN(Date.parse(v.files.at)));
}

/** In the reader's own time, with its zone. */
export const moment = (at: string, timeZone?: string) =>
  new Date(at).toLocaleString('en-US', { month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short', ...(timeZone ? { timeZone } : {}) });

/** Nothing where nothing is ever deleted, or there is nothing to say. */
export function filesLine(after: AfterPlan | undefined, timeZone?: string, now = Date.now()): string | undefined {
  const files = after?.files;
  if (!files) return undefined;
  const at = moment(files.at, timeZone);
  if (files.state === 'deleted') return `Your files were deleted for good on ${at}, because no trial or plan was running for ${after.keepDays} days. Your account and your workspaces are still here, empty.`;
  if (files.state === 'being_deleted') return 'Your files are being deleted for good now, because the days they were kept are over.';
  if (Date.parse(files.at) <= now) return `Your files were kept until ${at}. They can be deleted for good at any moment. Get a copy now, or start a plan.`;
  return `Everything you saved is kept until ${at}. After that it is deleted for good, unless a plan is running. Until then you and your agents can still search, use, correct, export and delete it.`;
}

/** The account page needs this one part of the answer. Nothing where there is none, or it cannot be had: /plan says it as well. */
export async function loadFilesLine(fetcher: (input: string, init?: RequestInit) => Promise<Response>): Promise<string | undefined> {
  try {
    const response = await fetcher('/v1/account/plan', { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } });
    const page: unknown = response.ok ? await response.json() : undefined;
    return isObject(page) && isAfterPlan(page.afterPlan) ? filesLine(page.afterPlan) : undefined;
  } catch {
    return undefined;
  }
}
