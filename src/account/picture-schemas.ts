import * as z from 'zod';
import { ULID_PATTERN } from '../ids.ts';
import { fileName } from '../library/schemas.ts';
import { workspaceId } from './schemas.ts';

/** The routes a person's browser shows and sends files with. Published in the contract, like the account API. */
export const FILE_PATH = '/v1/workspaces/:workspaceId/files/:referenceId';
/** One frame of a video, at most 1600 pixels each way. */
export const MAX_STILL_BYTES = 4 * 1024 * 1024;

export const UPLOAD_ROUTES = {
  prepareUploads: {
    method: 'POST',
    path: '/v1/workspaces/uploads',
    session: 'required',
    summary:
      'One-time addresses for files the person sends, in the order given, on this service and not on the website: for a page of the service itself, at the address it was opened at. PUT each file as it is to its own address, within ten minutes, without credentials: 201 {"alreadyThere","file"} means that it is in the library, and file is that file as the board has it, one entry of its files. ' +
      'It is saved with its own name, origin unknown and no label, in projectId if there is one and it is still there. The same bytes again are not a second file: alreadyThere is true, file is the one there was, and that one joins the project. So a file whose answer was lost can be sent again. The addresses end with this session. payload_too_large names every file over the limit in its issues, and then there is no address for any.',
    request: z.strictObject({
      workspaceId,
      projectId: z.string().regex(new RegExp(`^prj_${ULID_PATTERN}$`)).optional(),
      files: z.array(z.strictObject({ name: fileName, sizeBytes: z.number().int().min(1) })).min(1).max(50),
    }),
    response: z.strictObject({
      files: z.array(z.strictObject({ url: z.string().describe('For this one file, once. Never store or show it.'), expiresAt: z.string().describe('ISO 8601, UTC. While one file of the upload is arriving, the others get ten more minutes.') })),
    }),
  },
} as const;
