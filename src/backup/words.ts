import type { SafeDiagnostic } from '../diagnostics.ts';

/** What each reason means to the person at the terminal, and what to do next. */
const WORDS: Record<string, string> = {
  backup_already_running: 'Another backup or a database migration is running. Wait until it has ended, then try again.',
  backup_lock_lost: 'The connection to the database was lost or replaced during the backup, so it was not finished. Use a direct address of the database, not a pooled one, and try again.',
  backup_not_found: 'There is no such backup in this place. `backup list` shows those there are. If you expected some, check BACKUP_STORE and the settings of the place.',
  backup_unfinished: 'This backup was never finished: it has no manifest. Use another one from `backup list`.',
  backup_damaged: 'This backup is damaged: something in it is missing or is not what was written. Use another backup from `backup list`, or bring the damaged object back from a copy of the place. `backup check <id>` reads one to the end. Nothing skips this check.',
  backup_key_wrong: 'This was sealed with another key than the one in BACKUP_KEY. Use the key it was made with. Without that key nobody can read it.',
  backup_from_newer_version: 'The backup, or the removal log, comes from a newer version of Model Me than this one. Restore with that version or a later one.',
  backup_of_another_installation: 'The removal log in this place belongs to another installation. Give every installation a folder or a bucket of its own, and keep the backups and the log of one installation together.',
  backup_rows_hidden: 'This database role does not see every row, so its backup would have gaps. Run `migrate up` with BACKUP_DATABASE_URL set, or use a role that sees everything.',
  removal_log_missing: 'The removal log is not there, so it is unknown what was deleted for good since. Check that the disk is mounted and that the settings name the right place. If it is lost, bring back `about/removal-log` and the folders `removals`, `removal-marks` and `removal-index` from a copy of the place. For a new place on purpose, run `backup new-place` once. Nothing skips this check: without the log, deleted files of people could come back.',
  removal_log_damaged: 'An entry of the removal log is missing or damaged, so it is unknown what was deleted for good. Bring back the folders `removals`, `removal-marks` and `removal-index` from a copy of the place. Nothing skips this check: without the entry, deleted files of people could come back.',
  restore_target_not_empty: 'The database or the store for the files is not empty: there is something in it, of Model Me or of something else. A restore writes only into an empty one, so that nothing is overwritten. Use a new database and a new folder or bucket. If they are left over from a restore that stopped, empty both first.',
  restore_unfinished: 'A restore was begun in this database and never finished. Empty the database and the store for the files, then begin the restore again.',
  interrupted: 'The backup was interrupted and does not count. The next one uses the files that were already copied.',
  stored_file_missing: 'Something that should be in the place of the backups is not there.',
  storage_refused: 'The storage refused the request. Check the address, the bucket, the credentials and what they are allowed to do.',
  storage_timeout: 'The storage did not answer in time. Try again.',
  role_missing: 'A database role is missing. Run `migrate up` first.',
  role_can_bypass_row_security: 'A role of the service may bypass row security, which it must not.',
  unencrypted_connection: 'The connection to the database is not encrypted. Use an address that requires TLS.',
  ENOENT: 'A folder is not there. Check that BACKUP_FOLDER and MEDIA_ROOT exist and that their disks are mounted.',
  EACCES: 'A folder may not be read or written by this user. Check who BACKUP_FOLDER and MEDIA_ROOT belong to.',
  ENOSPC: 'The disk is full.',
};

export const inWords = ({ reason, sqlState }: SafeDiagnostic): string =>
  (reason === undefined ? undefined : WORDS[reason]) ?? `It failed for another reason (${sqlState === undefined ? reason ?? 'unclassified' : `database error ${sqlState}`}).`;
