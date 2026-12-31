/**
 * The closed set of error codes any transport may return. Messages are fixed per code so
 * that no handler, driver or runtime detail can reach a caller.
 */
export const ERROR_CATALOG = {
  invalid_request: { httpStatus: 400, retryable: false, message: 'The request is malformed.' },
  invalid_input: { httpStatus: 400, retryable: false, message: 'The operation input is invalid.' },
  unauthenticated: { httpStatus: 401, retryable: false, message: 'Authentication is required for this operation.' },
  invalid_setup_code: { httpStatus: 401, retryable: false, message: 'The setup code is wrong, expired or already used. Run the setup command for a new one.' },
  wrong_password: { httpStatus: 401, retryable: false, message: 'The email address or the password is wrong.' },
  password_refused: { httpStatus: 400, retryable: false, message: 'This password is too easy to guess: it is a common one, or the email address. Choose another.' },
  already_set_up: { httpStatus: 409, retryable: false, message: 'The owner already has an account here. Sign in with its email address and password.' },
  not_set_up: { httpStatus: 409, retryable: false, message: 'There is no account with a password here yet. Make it first.' },
  other_address_known: { httpStatus: 409, retryable: false, message: 'Somebody already uses this installation under another address. Use the address they signed in with.' },
  account_blocked: {
    httpStatus: 403,
    retryable: false,
    message:
      'This account was shut out by the people who run this service, so nothing was done. Nothing was deleted. No agent, key or new connection gets in until they lift it, so do not try again. ' +
      'Tell the user: signing in on the website shows whom to write to, also for a copy of everything they saved.',
  },
  workspace_deleted: {
    httpStatus: 410,
    retryable: false,
    message:
      'The person this workspace belongs to deleted it, so this call saved and changed nothing. Nothing can be saved in it any more, so do not try again. ' +
      'Tell the user, and keep your own copy of what you wanted to save.',
  },
  sign_in_again: { httpStatus: 403, retryable: false, message: 'This needs a sign-in of the last ten minutes. Nothing was deleted. Sign in again, then repeat it.' },
  forbidden: { httpStatus: 403, retryable: false, message: 'The caller is not allowed to perform this operation.' },
  host_not_allowed: { httpStatus: 403, retryable: false, message: 'The Host header is not allowed.' },
  origin_not_allowed: { httpStatus: 403, retryable: false, message: 'The Origin header is not allowed.' },
  not_found: { httpStatus: 404, retryable: false, message: 'The requested resource does not exist.' },
  unknown_operation: { httpStatus: 404, retryable: false, message: 'The operation does not exist.' },
  file_address_gone: {
    httpStatus: 410,
    retryable: false,
    message: 'This file address does not work: it was used, is older than ten minutes, or was never given out. Ask for a new one with upload_prepare, download_prepare or library_export.',
  },
  agent_request_expired: { httpStatus: 410, retryable: false, message: 'This request from an agent has expired or was changed. Start again from the agent.' },
  workspaces_changed: { httpStatus: 409, retryable: false, message: 'The workspaces of this account have changed since they were shown. Load them again and ask the person again.' },
  approval_ended: { httpStatus: 410, retryable: false, message: 'This link has ended: it was answered, is older than 24 hours, or is not for this account. Ask the agent again.' },
  approval_changed: { httpStatus: 409, retryable: false, message: 'Something changed since the agent asked or since it was shown. Nothing was deleted. Ask the agent again.' },
  account_closing: { httpStatus: 409, retryable: false, message: 'This account is being closed, so it cannot be opened any more.' },
  terms_changed: { httpStatus: 409, retryable: false, message: 'Another version of the Terms is in force than the one that was shown. Nothing was kept. Load the page again.' },
  closing_changed: { httpStatus: 409, retryable: false, message: 'Something changed since it was shown. Nothing was deleted. Load it again and ask the person again.' },
  removal_not_logged: {
    httpStatus: 503,
    retryable: true,
    message:
      'Deleted from the library, but not yet written down for the backups, so it is not finished: a backup restored now could bring it back. ' +
      'The service tries again every minute by itself. Do the same again in a minute to hear whether it is finished; nothing is deleted twice.',
  },
  method_not_allowed: { httpStatus: 405, retryable: false, message: 'The HTTP method is not allowed here.' },
  version_conflict: {
    httpStatus: 409,
    retryable: false,
    message: 'The record changed since it was read. Read it again before deciding whether to retry.',
  },
  name_taken: { httpStatus: 409, retryable: false, message: 'Another project in this library already has this name. Choose another name.' },
  mutation_key_reused: { httpStatus: 409, retryable: false, message: 'This mutationKey was already used with different input.' },
  already_done: {
    httpStatus: 409,
    retryable: false,
    message: 'This was done before, and its answer is no longer kept. Nothing was changed now. Read the library again to see what is there.',
  },
  media_not_ready: {
    httpStatus: 409,
    retryable: false,
    message: 'A file of this upload did not arrive, so nothing was saved. The issues name every one: send those again, or leave them out.',
  },
  media_already_saved: {
    httpStatus: 409,
    retryable: false,
    message: 'A file of this upload is saved already, so nothing was saved now. The issues name every one: leave them out.',
  },
  // Not 402, on which some programs pay by themselves, and not 507, which others send again and again.
  storage_full: {
    httpStatus: 409,
    retryable: false,
    message:
      'The account has no room left for this, so it was not uploaded. Everything saved is still there and can be searched, used, corrected, exported and deleted. ' +
      'Tell the user. Deleting files makes room at once: library_remove asks them to approve it. The page /plan of their Model Me account shows what is used.',
  },
  no_plan: {
    httpStatus: 409,
    retryable: false,
    message:
      'This account has no trial or plan running, so new files are not taken and nothing was uploaded. What is in the library now can still be searched, used, corrected, exported and deleted. ' +
      'Tell the user. Whether their files are kept without a plan, and until when, is on the page /plan of their Model Me account. Whether to start a plan is for them to decide there.',
  },
  plan_running: { httpStatus: 409, retryable: false, message: 'This account has a plan already, or its first payment is still being processed. Nothing new was started. Load the page again to see it.' },
  offer_changed: { httpStatus: 409, retryable: false, message: 'The terms or the end of the trial have changed since they were shown. Nothing was started. Load the page again and read them first.' },
  last_sign_in_method: { httpStatus: 409, retryable: false, message: 'The last sign-in method cannot be disconnected.' },
  payload_too_large: { httpStatus: 413, retryable: false, message: 'Too large. A call: send fewer at once, for example half the files in each reference_save. A file: it is over the size limit of this service.' },
  unsupported_media_type: { httpStatus: 415, retryable: false, message: 'The request body must be application/json.' },
  unsupported_file_type: {
    httpStatus: 415,
    retryable: false,
    message: 'The file is not one of the supported formats: JPEG, PNG, WebP, MP4, MOV, WebM, MP3, WAV, M4A. The type is read from the content, not the name. Turn a HEIC photo into a JPEG first.',
  },
  range_not_satisfiable: { httpStatus: 416, retryable: false, message: 'The requested byte range is not available for this file.' },
  checksum_mismatch: {
    httpStatus: 422,
    retryable: true,
    message: 'The file that arrived does not match the size or SHA-256 that was announced. Nothing was kept; upload it again.',
  },
  rate_limited: { httpStatus: 429, retryable: true, message: 'Too many requests. Retry after the indicated delay.' },
  internal: { httpStatus: 500, retryable: false, message: 'The operation failed unexpectedly.' },
  service_unavailable: {
    httpStatus: 503,
    retryable: true,
    message: 'The service is temporarily unavailable. Retry with backoff.',
  },
} as const satisfies Record<string, { httpStatus: number; retryable: boolean; message: string }>;

export type ErrorCode = keyof typeof ERROR_CATALOG;

export const ERROR_CODES = Object.keys(ERROR_CATALOG) as [ErrorCode, ...ErrorCode[]];

export interface InputIssue {
  /** Dot-separated path into the input; empty string for the input object itself. */
  path: string;
  message: string;
}

export interface OperationFailure {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  issues?: InputIssue[];
  /** With `rate_limited` when an agent called too often: how long it has to wait, and what to do then. */
  retryAfterSeconds?: number;
  nextStep?: string;
}

export function failure(code: ErrorCode, issues?: InputIssue[]): OperationFailure {
  const entry = ERROR_CATALOG[code];
  return { code, message: entry.message, retryable: entry.retryable, ...(issues ? { issues } : {}) };
}

/** The answer to an agent that calls too often, on every way in. It has to be enough on its own. */
export function calledTooOften(seconds: number): OperationFailure & { nextStep: string } {
  return {
    ...failure('rate_limited'),
    retryAfterSeconds: seconds,
    nextStep:
      `Nothing was done, and a mutationKey or a file address in this call is not used up. Every call is refused for ${seconds} more ${seconds === 1 ? 'second' : 'seconds'}: ` +
      'wait that long, then send the same call again.',
  };
}

/** Thrown by handlers to return a catalogued error. Anything else thrown becomes `internal`. */
export class OperationError extends Error {
  readonly code: ErrorCode;

  /** Which input fields the error is about. Written by this codebase, never copied from a caller. */
  readonly issues: InputIssue[] | undefined;

  constructor(code: ErrorCode, options?: ErrorOptions & { issues?: InputIssue[] }) {
    super(ERROR_CATALOG[code].message, options);
    this.name = 'OperationError';
    this.code = code;
    this.issues = options?.issues;
  }
}
