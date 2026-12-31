import { randomBytes } from 'node:crypto';
import * as z from 'zod';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import type { ObjectName } from './place.ts';
import type { Vault } from './vault.ts';

/**
 * What a backup is made of. It is written last, so a backup without one was never finished and counts as
 * none. It is sealed like everything else, so what it says about sizes and checksums can be relied on.
 */
const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);
const size = z.number().int().nonnegative();
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** The file of one reference. `size` and `sha256` are those of the file itself. */
const file = z.strictObject({ workspaceId: id, mediaId: id, referenceId: id, size, sha256: SHA256 });
export type BackedUpFile = z.output<typeof file>;

export const manifestSchema = z.strictObject({
  format: z.literal(1),
  backupId: z.string(),
  instanceId: z.string(),
  /** The moment the copy of the database shows, by the database's own clock. */
  takenAt: z.iso.datetime(),
  version: z.string(),
  migrations: z.array(z.strictObject({ kind: z.enum(['versioned', 'repeatable']), name: z.string(), checksum: z.string() })),
  database: z.strictObject({ size, sha256: SHA256, rows: z.record(z.string(), size) }),
  files: z.array(file),
  /** Removed between the copy of the database and the copy of the file. A restore leaves their records out. */
  goneMeanwhile: z.array(file),
  /** Saved in the library, but its own storage had lost or damaged them before this backup. */
  missing: z.array(file),
  /** The entries of the removal log at the end of this backup, by their names there. A later restore misses them if they are gone. */
  removals: z.array(z.strictObject({ name: z.string(), at: z.iso.datetime() })),
  /** Up to this moment the turns have come to read files again that lie in the place (create.ts). */
  readAgainUntil: z.iso.datetime(),
});
/** An entry of the removal log outlives the backups it matters to by this much, because clocks and long transactions differ. */
export const LOG_MARGIN_MS = 86_400_000;
export type Manifest = z.output<typeof manifestSchema>;

/** `20261229T101500123Z-1a2b3c4d`: sorts by time, and the time can be read without the key. */
const BACKUP_ID = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-[0-9a-f]{8}$/;
export const newBackupId = (at: Date): string => `${at.toISOString().replace(/[-:.]/g, '')}-${randomBytes(4).toString('hex')}`;
export function takenAtOf(backupId: string): Date | undefined {
  const [, year, month, day, hour, minute, second, milli] = BACKUP_ID.exec(backupId) ?? [];
  return year === undefined ? undefined : new Date(`${year}-${month ?? ''}-${day ?? ''}T${hour ?? ''}:${minute ?? ''}:${second ?? ''}.${milli ?? ''}Z`);
}

const manifestName = (backupId: string): ObjectName => `manifests/${backupId}`;
export const databaseName = (backupId: string): ObjectName => `database/${backupId}`;
export const mediaName = (vault: Vault, file: Pick<BackedUpFile, 'workspaceId' | 'mediaId'>): ObjectName => vault.nameFor('media', file.workspaceId, file.mediaId);

/** Every finished backup, the oldest first. */
export async function finishedBackups(vault: Pick<Vault, 'place'>): Promise<string[]> {
  return [...(await vault.place.list('manifests')).keys()].filter((name) => takenAtOf(name) !== undefined).sort();
}

export const writeManifest = (vault: Vault, manifest: Manifest) => vault.putJson(manifestName(manifest.backupId), manifestSchema.parse(manifest));

export const deleteManifest = (vault: Pick<Vault, 'place'>, backupId: string): Promise<void> => vault.place.remove(manifestName(backupId));

export async function readManifest(vault: Vault, backupId: string): Promise<Manifest> {
  if (takenAtOf(backupId) === undefined) throw new ClassifiedError('backup_not_found');
  const manifest = await vault.getJson(manifestName(backupId), manifestSchema).catch(async (error: unknown) => {
    const { reason } = diagnose(error);
    // Something else here opens with this key, so it is not the key.
    if (reason === 'backup_key_wrong' && (await vault.fits())) throw new ClassifiedError('backup_damaged');
    if (reason !== 'stored_file_missing') throw error;
    const begun = (await vault.place.list('database')).has(backupId);
    throw new ClassifiedError(begun ? 'backup_unfinished' : 'backup_not_found');
  });
  if (manifest.backupId !== backupId) throw new ClassifiedError('backup_damaged');
  return manifest;
}
