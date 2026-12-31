# Backups and restore

For whoever runs an installation.

Off until you set it up. Without it there is no backup, no removal log and no extra call to anybody.

## In short

- A backup holds the database and every saved file, encrypted before it leaves with a key that only you have.
- It goes to a folder, or to a second bucket with credentials of its own. Files that are there already are not copied again. The schedule in the
  service reads each of them again within about 30 days, and repairs a damaged one from the library.
- What a person deletes for good is also written into a **removal log** beside the backups, before they are told it is done. A restore reads
  the whole log and leaves those things out.
- The small copies the service makes of each picture (three, up to 1600 pixels) are in **no** backup. They are made again from the originals when somebody looks, so `backup check` and a restore never call them missing.
  They do not count as storage of the person either, in `/plan` or in a limit, but they do take room on your disk or in your bucket: plan about a tenth of a megabyte for a photo.
- A restore goes into an empty database and an empty store only. Everybody signs in again, and every agent is connected again.

**What it costs you.** Room for one copy of every file, plus a small copy of the database for each backup kept, about ten of them. While a
place for backups is set, a deletion needs that place: if it cannot be reached, the person reads that the deletion is not finished, and it
is tried again every minute.

**What it does not do.** What was saved after the last backup is lost with the installation, so the time between two backups is what you can lose.
Changes of names and descriptions are not in the log: an old backup brings the old words back. An agent that sends an old call again
after a restore may save the same file twice, because the record of answered calls is not kept.

## Accounts that are closed

Where people may close their account or delete a workspace (`ACCOUNT_PAGE=on`), the removal log decides when that is done:

- Nothing is erased before the log has an entry that says so. It is written directly before the first erasing, and once more directly before the last. So the entry has the time of
  the erasing and not that of the press: a closing can wait for days, for a subscription that has to end or for storage that is away, and the backups made meanwhile still hold everything.
- While the place of the backups is away, a closing waits. Nobody gets in any more from the press on, the person reads that the rest goes on by itself, and the service tries again
  every five minutes.
- What backups still hold of a closed account goes with them: at most 30 days after it was erased, with the default settings.
- **In the Cloud edition `ACCOUNT_PAGE=on` needs a place for backups.** Without one the service does not start and names `BACKUP_STORE`. On your own server the page works without
  backups. Then nothing is written down, and a copy you made yourself still has everything.

### When a closing waits for settings

What a closing needs is written down when the person presses: an entry in the removal log, and in the Cloud edition the end of the plan. **The settings of a later start do not change that.** A
service that lacks one of the two erases nothing, leaves the closing as it is, and logs an error, `account.closing_needs`, once an hour and for each thing that is missing:

| `reason` | What is missing | The usual way on |
| --- | --- | --- |
| `removal_log` | This database has begun a removal log, or was restored from a backup, and the service has no `BACKUP_STORE`. It holds for whole accounts and for single workspaces. | Set the `BACKUP_…` settings again. |
| `end_subscription` | The person was at Stripe, or was restored from a backup of the Cloud edition and not looked up at Stripe since, and the service does not run as Cloud. | Start it as Cloud again. |

Then the closings go on by themselves. `account closings` lists them: when each was pressed and what it still needs. Single files, characters, scenes or projects that a person deleted are treated the same way: they are gone from the library, but the library page says that it is not finished, and at `/approve` person and agent read
`removal_not_logged` until the log has them, and the log line is `removals.not_logged` with the reason `removal_log_not_set`.

**If you give up the backups, or leave the Cloud edition, on purpose**, closings that wait would wait for ever. Nobody gets into those accounts, but their files are still there. Switching a setting off never decides that for you.
Two commands do, on the server and with the service's own settings (Compose: `docker compose exec app node dist/cli/account.js …`). Without the word `confirm` each only says how many it is about and what is lost:

- **`account close-without backups confirm`.** The database forgets that it had a removal log. What waits goes on without an entry, deletions that waited for one count as finished, and later ones need none.
  **What is lost:** nothing knows any more what was deleted. Whoever restores an old backup brings back those accounts, workspaces and files, and all that is deleted afterwards. So delete the old backups wherever they lie. If you want backups again
  later, begin with an empty place. Before it, take the `BACKUP_…` settings away and start the service again: while `BACKUP_STORE` is set the command refuses. If more than one server runs, do that on all of them.
- **`account close-without plans confirm`.** The accounts that wait now go on without the end of their plan. **What is lost:** nobody ends it. A subscription goes on being charged, a payment page that is still open can still be paid, and
  once the account is erased nothing here knows whose it was. The command names the customers at Stripe. First cancel their subscriptions in the Stripe dashboard and see to it that no payment page of theirs is open. It is about those accounts only: when somebody else who was
  at Stripe closes their account later, that one waits as well, and you decide again. In the Cloud edition it refuses.

### Storage that is away

A disk that is not mounted, or a bucket that does not answer to its name, never counts as "the file is deleted", for a file and for its small copies: a closing, a single deletion and the cleanup keep what points at them and try again. The service also never makes the
folder of all files (`blobs`) anew while it knows that there was one. **After a start with the disk away it does not know**: then an upload would make a new folder on the wrong disk. Mount the disk so that its folder cannot be written to while the disk is away.

## How long a deleted file stays in a backup

**At most 30 days**, with the default settings and a backup every day: a backup is deleted when it is over 28 days old, at the next
backup that succeeds. In general it is `BACKUP_KEEP_DAYS` plus the time to the next successful backup, and a day of margin.

- The **file itself** normally goes with the next backup, so within a day: a restore would never bring it back, so it is not kept
  for older backups either. A copy that no finished backup speaks of yet, because its backup was interrupted, goes once it is a day old. Its **record** (description, tags, names) stays inside the encrypted copies of the database until those are old.
- **If backups stop succeeding, nothing is deleted**, because deleting is the last step of a backup. The newest backup is kept
  however old it is. This is reported every day as `backup.overdue`; the 30 days hold only while somebody acts on it.
- **Versioning of the bucket has to be off**, and so has any copy or history the provider keeps of it. Otherwise deleted objects stay there.
- This is about these backups only. A database host may keep a history of its own, which this does not reach.

An entry of the removal log is kept until the backups that are older than it are really gone, by the clock of the database. If one of the
backups that stay cannot be read, no entry is forgotten. It holds random ids and a time, no name.

## Set it up

| Setting | Default | Notes |
| --- | --- | --- |
| `BACKUP_STORE` | none | `folder` or `s3`. Turns on the removal log and the commands. The service needs it as well, not only the command that makes the backups: the service writes the log. Any other `BACKUP_…` setting without it refuses to start. |
| `BACKUP_FOLDER` | none | With `folder`: an absolute path that exists, on another disk than the data. |
| `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION` | none, none, `auto` | With `s3`: a private bucket for this alone, best with another provider or account. |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` (or `_FILE`) | none | Allowed to read, write, list and delete in that bucket and nowhere else. |
| `BACKUP_KEY` (or `BACKUP_KEY_FILE`) | none | 32 random bytes: `openssl rand -base64 32`. |
| `BACKUP_KEEP_DAYS` | `28` | 7 to 3650. All of the last 24 hours stay, then the newest of each day for 7 days, then the newest of each week. |
| `BACKUP_DATABASE_URL` | none | The **direct** address of the database, as user `model_me_backup` with a long password of your choice. `migrate up` makes this role from it: it reads what a backup holds and can write nothing. |
| `BACKUP_EVERY_HOURS` | none | 1 to 168. Lets the running service make the backups. Needs `BACKUP_DATABASE_URL`. |

**Keep a copy of the key somewhere else.** Whoever loses it loses every backup, and nobody can help. It cannot be changed in place: for a
new key, [start with a new place](#change-to-a-new-place), and delete the old one once you no longer need it. The service holds the key too, because it writes
the removal log. So the key protects against whoever gets at the bucket, not against whoever gets into the service.

One place belongs to one installation. A second one is refused.

### Change to a new place

The database remembers that a removal log was begun. So **an empty place is refused** (`removal_log_missing`), because it usually means that
a disk is not mounted or a setting is wrong. Until the right place is back, deletions do not finish and no backup is made. To move on purpose:

- **Take everything along (best).** Stop the service, copy the whole place, change the setting, start again. The key stays the same.
- **Begin with nothing**, also for a new key. Stop the service, change the settings to an empty folder or bucket, run `backup new-place` once, start
  the service, and make a backup at once. A place that holds backups or entries without their log is refused.

**Backups that stay in an old place get no further removals.** Whoever restores one of them brings back everything that was deleted since
the move, and nothing warns them. They are not thinned out either, so the 30 days do not hold there. Delete the old place as soon as you can do without it.

### Hosted

1. Make the bucket and its credentials. Set the settings above **for the app and for the migrate step**.
2. Run `migrate up`. It says `migrate.backup_role_ready`.
3. Restart the app. About a minute later it makes the first backup and logs `backup.finished`.
4. Try a restore into a new database and a new bucket before you rely on it.

With more than one server only one makes a backup at a time, and none is made twice.

### Compose

[compose.backup.yaml](../../compose.backup.yaml) adds a folder and a one-off command:

```sh
(umask 077 && openssl rand -base64 32 > .local/secrets/backup_key) && chmod 644 .local/secrets/backup_key
sudo mkdir -p /mnt/second-disk/model-me && sudo chown 1000:1000 /mnt/second-disk/model-me
export COMPOSE_FILE=compose.yaml:compose.backup.yaml MODEL_ME_BACKUP_DIR=/mnt/second-disk/model-me   # or in .env
docker compose up -d --build --wait
docker compose run --rm backup create        # once a day, from cron
```

## The commands

`docker compose run --rm backup …`, `node dist/cli/backup.js …` in the image, or `npm run backup -- …` in a checkout.

| Command | What it does |
| --- | --- |
| `backup create` | Makes a backup, then deletes what is old. It says how many files were there already and not read again. `--copy-again` copies those as well, which repairs damaged ones. |
| `backup list` | The finished backups. |
| `backup check [id]` | Reads a backup to the end, as a restore would, and compares every checksum. Writes nothing. Downloads everything once. |
| `backup restore <id\|latest>` | Restores into an empty database and an empty store. |
| `backup new-place` | Begins a removal log in an empty place, after a [move on purpose](#change-to-a-new-place). |

They end with 0 when everything is there, 1 when it failed, 2 when they were called wrongly, and **3 when it was done but files are
missing**; those are listed by workspace and reference id.

`create` needs `BACKUP_DATABASE_URL`, or `DATABASE_URL` of a role that sees every row, and the settings of the library's store.
`restore` needs `DATABASE_URL` of the owner, and the settings of the **new** store. `new-place` needs the same database address as `create`.

### Is an old copy still good?

A file that is in the place already is taken as good by its name and size. Damage inside it does not show at once:

- **With `BACKUP_EVERY_HOURS`** each backup also reads the files whose turn has come, about one in 28 with a backup a day, so that **every file is
  read again within about 30 days**. A damaged one is copied again from the library and reported. Until its turn comes, damage goes unnoticed.
- **A copy that is known to be bad**, because its original could not be read, is listed as missing. Every later backup, also `backup create`, tries it
  again and lists it until it is there.
- **With `backup create`**, by hand or from cron, none is read again. Run `backup check` about once a month. It repairs nothing;
  `backup create --copy-again` does.
- The copies of the database and files that are only in older backups are read by `backup check <id>` and by a restore, and by nothing else.

A backup does not stop anybody from saving or deleting. Only `migrate up` and a backup wait for each other: a backup is refused while a
migration runs, and a migration waits up to a minute while the database is copied.

## Restore

1. **Stop the old service**, if it still runs, and its schedule. Two installations must not write into one place.
2. Have an **empty** database (PostgreSQL 17) and an **empty** folder or bucket. Empty means nothing of anybody: no table of another program and no
   other file either. Extensions of the database, empty folders and `lost+found` do not count. Never delete the old ones first.
3. Run `backup restore latest`, or an id from `backup list`, with the key and the place of the backups, the owner's `DATABASE_URL`,
   `APP_DATABASE_URL` (and `BACKUP_DATABASE_URL`) with the passwords the roles should have, and the settings of the new store.
4. Read what it prints. Files that are missing are listed. Their records are kept, so that you can say what is gone.
5. Start the service with the new database and the new store. Everybody signs in again and connects their agents again.

**To try it out**, restore into a new database and a new store, and do not start a service on them with the settings of the running one. It would go on with closings that are
under way and write into the removal log of the other. Leave the `BACKUP_…` settings and `ACCOUNT_PAGE` away: closings then wait and erase nothing, and `account.closing_needs` in its log is expected. In the Cloud edition take a test key of Stripe and a mail
address that is yours; every plan then reads as "none", which is true for that key.

On Compose, beside the installation you have or instead of it:

```sh
docker compose down                                            # keeps the old volumes
export COMPOSE_PROJECT_NAME=model-me-restored                  # new, empty volumes
docker compose run --rm backup restore latest
docker compose up -d --wait
```

A restore first reads the manifest, the whole removal log and the copy of the database. Only then does it write. From before the first file
until the end the service is locked out of the database. If it stops anywhere, the database keeps a mark that a restore is under way:
the service stays closed (`/readyz` answers 503), and `migrate up` changes nothing and says `restore_unfinished`.
Empty the database and the store, and begin again.

### What a restore means for people

Tell them before you open the doors again. Everything goes back to the moment of the backup, except what was deleted for good:

- **They sign in again, and every agent is connected again.** Sessions, keys and links are in no backup.
- **What was saved, renamed or corrected after the backup is gone**, and an account that was made after it is gone with everything in it.
- **What was deleted for good stays away**, single files as well as whole workspaces and accounts. A closing that was under way when the backup was made goes on by itself.
  Somebody who pressed after the backup, and whose deletion had not yet begun, is back and has to press again.
  Every closing needs the removal log from now on, also one that was pressed before you had any backups. Without the `BACKUP_…` settings it [waits](#when-a-closing-waits-for-settings).
- **What they agreed to** and when is as it was. Somebody who agreed after the backup has to agree again when they sign up again, or is asked again where `ASK_TERMS` is on.
- **A blocked account stays blocked.** But a block made after the backup is gone, and a block lifted after it stands again. **Before you start the service** go through your own notes since then,
  and run `account block` and `account unblock` again. In the Cloud edition this counts for money too: the plan of everybody who is blocked at the start is ended at Stripe, also one that was chosen
  after the block was lifted.
- **A mail about storage can be missed, and one can come twice.** One that was waiting is not sent any more, and what is already reached when their plan is read counts as told; `/plan` always shows it. But of a mail that was sent
  after the backup nothing is known here. Somebody who was below 80 or 95 percent when the backup was made, was told after it, and reaches the same mark again after the restore gets the same mail again.

In the Cloud edition also:

- **What the backup says of plans is not believed.** Until Stripe was read again, which begins at the start of the service, `/plan`, closing an account and new uploads answer "try again in a moment"
  (`service_unavailable`), and nothing is said, offered or started. Finding, using, exporting and deleting go on. Stripe knows best: a plan that was started, changed or cancelled after the backup is as it is
  there, and a trial that was used after it stays used. If Stripe cannot be reached, this lasts until it can.
- **Files that were deleted 30 days after a plan stay away.** For files that were not yet due the days are counted again once Stripe was read, and both mails come again, because nothing here knows which were sent.
- **Every payment page at Stripe that is still open is closed first**, also one that was opened after the backup, because nothing here knows what it offered. Whoever was about to pay starts again on `/plan`. Whoever paid at that very moment has their plan. As long as
  one page cannot be closed for certain, the plan stays unknown.
- **Somebody whose account is not in the backup may still pay.** Their subscription at Stripe goes on and nothing here knows it; a message from Stripe about it can be reported as
  `billing.customer_unknown`. Look in the Stripe dashboard at every customer made since the backup, end what belongs to nobody here, and write to them. What to pay back is the owner's decision.

### When a restore refuses

There is no switch that skips a check. What was deleted for good could otherwise come back, and nobody would notice.

| It says | What you can do |
| --- | --- |
| The removal log is missing, or an entry is damaged or missing. `backup create` and `backup check` say the same, and no new backup is made until it is solved. | Bring back `about/removal-log`, `removals/`, `removal-marks/` and `removal-index/` from a copy of the place, without deleting what is there. The copy has to be as new as the last deletion. |
| The removal log belongs to another installation | The settings name the wrong place, or two places were mixed. Bring back the log that belongs to these backups. |
| The manifest or the copy of the database is damaged | Take another backup from `backup list`. The log still applies to it. |
| No manifest | That backup was never finished. Take another one. |
| Another key | Use the key it was made with. |
| Not empty | Use a new database and a new store. |
| `restore_unfinished`, from `migrate up` or `backup create` | A restore stopped in this database. Empty the database and the store, and restore again. |
| Newer version | Restore with the version that made it, or a later one. |

**What it cannot see.** Every deletion is written down in three folders of the place, and every backup names all of them again. So a lost entry shows, also when
its mark is lost with it. But if **the whole place is set back to an earlier state**, by a snapshot or an old copy, everything in it fits
together, and nothing inside it can tell that later deletions are missing. After such a step, those deletions have to be made again by hand.

**When the place goes away in the middle of a deletion.** After the last write the service looks once more whether the log is there and reads back what it wrote.
Only then does the person read "Deleted for good". What remains: a disk that comes and goes several times within that one second, and a place that loses what it had
already confirmed and given back. Mount the disk so that its folder does not exist, or cannot be written to, while the disk is away.

"An entry had lost a companion object" is no refusal: the entry itself is whole and is applied, and the next backup puts the rest back.

If the log cannot be brought back at all, these backups cannot be restored. Start a new installation, and let people save again
what they have exported or kept. That is hard, and it is the honest limit. To make it unlikely, copy the whole place to a third one now and then.

## What is reported

In the log, and to Sentry if `SENTRY_DSN` is set, as fixed words and numbers, with no name of a file or a person:

| Event | Meaning | What to do |
| --- | --- | --- |
| `backup.finished` (info) | Numbers: files, copied now, there already, of those read again and repaired, old backups deleted | Nothing |
| `backup.failed` with `reason` or `sqlState` | No backup was made. It is tried again within the hour. | Look up the reason; `backup create` by hand prints it in words. |
| `backup.overdue` with `hours` | The newest backup is older than one and a half times the interval. Once a day. | Act today: nothing is protected, and nothing old is deleted. |
| `backup.files_missing` with `count` | The library's own store has lost or damaged files. The backup is finished without them. | `backup create` lists them. An earlier backup may still have them. |
| `backup.copies_repaired` with `count` | Files in the place were damaged, and were copied again from the library. | Look after that disk or bucket. Run `backup check`: other copies may be damaged too. |
| `backup.thinning_failed` | The new backup is complete, but old ones were not cleared away. | Look up the reason. Deleted files stay longer until it works. |
| `removals.log_unusable` | Told once after a start: the removal log cannot be used, for example a wrong key, another installation's place, or a disk that is not mounted. Deletions do not finish. | Look up the reason. After a changed setting start again; a place that comes back is noticed within a minute. |
| `account.closing_needs` | A closing waits, because this service lacks what it needs: `removal_log` or `end_subscription`. Once an hour. | See [When a closing waits for settings](#when-a-closing-waits-for-settings). |
| `removals.not_logged` | A deletion could not be written into the removal log. With the reason `removal_log_not_set` the service has no `BACKUP_…` settings, although this database has a log. The person was told that it is not finished, and reads "Deleted for good" when they open the link again after it is. | Bring the place back. It is tried again every minute. |

With `BACKUP_EVERY_HOURS` the service reports all of these. With cron only `backup create` does, so **a cron job that no longer runs is
not noticed**. Let cron tell you, or look at `backup list` now and then.

## Without a place for backups

Everything works as before. A deletion removes the records and the files, and is written down nowhere else. If you copy the
database and the files yourself, and bring such a copy back, **everything that was deleted since is back**, and so are old sessions
and keys. You would have to delete those things again by hand.
