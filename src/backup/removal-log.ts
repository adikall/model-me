import * as z from 'zod';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import { finishedBackups } from './manifest.ts';
import type { ObjectName } from './place.ts';
import { each } from './vault.ts';
import type { Vault } from './vault.ts';

/**
 * What was removed for good, written down outside the database (decision 0026).
 *
 * A backup is a copy of an earlier moment, so restoring one brings back what was removed since. This
 * log lies with the backups, a restore reads all of it, and whatever it names is not brought back.
 * It holds opaque ids and a time: no name, description, tag or address.
 */
export interface Removal {
  /** The same removalId twice is one removal, so a call that may have failed is simply made again. */
  removalId: string;
  /** Or the id of a person, with `wholeWorkspace`: then everything of theirs stays away, whether its workspaces have entries or not. */
  workspaceId: string;
  /** References, characters, scenes and projects. With `wholeWorkspace`, also the id of the person if they are erased with it. Without that, the person stays. */
  recordIds: string[];
  /** The stored files that go. */
  mediaIds: string[];
  /** Nothing of this workspace comes back. Write it directly before erasing, when nothing can stop it any more. */
  wholeWorkspace: boolean;
  /** By the clock of the database (`now()` in the transaction that deletes), never by that of this computer: it is compared with the moment a backup shows, which is the database's too. */
  at: Date;
}

export interface RemovalLog {
  /** Resolves only when the entry is durable outside the database. */
  record(entry: Removal): Promise<void>;
}

/**
 * How it lies there. An entry is one object, named after everything it says. So it is never written over with
 * anything else, whoever writes at the same moment or comes late: a call that knows less than an earlier one makes a
 * second entry, and whoever reads joins the two. No lock is needed for that, and none can be lost.
 *
 * Beside an entry are a mark, and its name in an index, each in a folder of its own: all three are there, and
 * were read back, before anybody is told. So an entry that is lost later shows, also when its mark is lost with it.
 * An entry without the other two is whole; the next backup puts them back. The two hold the time of the entry. What a
 * writer that was held up leaves of an entry that was forgotten meanwhile is known by it as old, and not as a loss.
 *
 * The beginning of the log is an object too, and says which installation it belongs to. A log that is not there is
 * therefore something else than a log without entries. It is looked at before and after the writes of every removal: a
 * disk that is no longer mounted leaves an empty folder behind, and what is written there is lost.
 */
export interface SealedRemovalLog extends RemovalLog {
  /** Makes sure that the log is there and belongs to this installation. Begins it only where none ever was. */
  begin(): Promise<void>;
  /**
   * Every entry by its name. Fails when the log or one of its entries is missing or cannot be read. An entry from
   * before `since` may be missing: no backup that is asked about needs it, and it may have been forgotten.
   */
  readAll(since?: Date): Promise<Map<string, Removal>>;
  /** The names of entries that lack their mark or their name in the index. Nothing is lost by that. */
  incomplete(since?: Date): Promise<string[]>;
  /** Puts back what `incomplete` finds, and answers how many. */
  repair(since?: Date): Promise<number>;
  /** Forgets every entry from before this moment, and what is left of any. Asks `go` before each, and stops where it fails. */
  forgetBefore(moment: Date, go?: () => Promise<void>): Promise<void>;
}

/** Whether this installation has ever begun a log, as its database remembers it. */
export interface Begun { known: () => Promise<boolean>; remember: () => Promise<void> }
const NOT_KNOWN: Begun = { known: () => Promise.resolve(false), remember: () => Promise.resolve() };

const BEGINNING: ObjectName = 'about/removal-log';
/** Written after the entry, and looked at before the entries, so that one that is being written never looks lost. */
const WITNESSES = ['removal-index', 'removal-marks'] as const;
const beginning = z.strictObject({ format: z.literal(1), instanceId: z.string(), begunAt: z.iso.datetime() });
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const ids = { removalId: id, workspaceId: id, recordIds: z.array(id), mediaIds: z.array(id) };
const time = z.iso.datetime().transform((value) => new Date(value));
const entry = z.strictObject({ ...ids, wholeWorkspace: z.boolean(), at: time });
const witness = z.strictObject({ at: time });
const acceptable = z.object({ ...ids, wholeWorkspace: z.boolean(), at: z.date() });
const union = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])].sort();
const notThere = (error: unknown): undefined => {
  if (diagnose(error).reason === 'stored_file_missing') return undefined;
  throw error;
};
/** The beginning was opened with this key before, so an object that asks for another one is damaged. */
const damaged = (error: unknown): never => {
  const { reason } = diagnose(error);
  throw reason === 'backup_damaged' || reason === 'backup_key_wrong' || reason === 'stored_file_missing' ? new ClassifiedError('removal_log_damaged') : error;
};
const ALWAYS = new Date(-8.64e15);

/** `instanceId` is that of the installation the log has to belong to: the running one, or the one a backup was made of. */
export function createRemovalLog(vault: Vault, instanceId: () => Promise<string>, begun: Begun = NOT_KNOWN): SealedRemovalLog {
  const { place } = vault;
  let own: Promise<string> | undefined;
  const mine = (): Promise<string> => (own ??= instanceId().catch((error: unknown) => { own = undefined; throw error; }));

  const isThere = async (): Promise<boolean> => {
    const found = await vault.getJson(BEGINNING, beginning).catch(notThere);
    if (found && found.instanceId !== (await mine())) throw new ClassifiedError('backup_of_another_installation');
    return found !== undefined;
  };
  const confirm = async (): Promise<void> => { if (!(await isThere())) throw new ClassifiedError('removal_log_missing'); };
  const nameOf = ({ removalId, workspaceId, recordIds, mediaIds, wholeWorkspace, at }: Removal): string =>
    vault.nameFor('removals', JSON.stringify([removalId, workspaceId, recordIds, mediaIds, wholeWorkspace, at.toISOString()])).slice('removals/'.length);
  const read = async (name: string): Promise<Removal> => {
    const found = await vault.getJson(`removals/${name}`, entry);
    if (nameOf(found) !== name) throw new ClassifiedError('backup_damaged');
    return found;
  };
  /** What was seen of an entry that is not there itself: is all that is left of it from before this moment, or gone as well? */
  const wasForgotten = async (name: string, since: Date): Promise<boolean> => {
    for (const folder of WITNESSES) {
      const found = await vault.getJson(`${folder}/${name}`, witness).catch(notThere).catch(damaged);
      if (found && found.at >= since) return false;
    }
    return true;
  };
  const look = async (since: Date): Promise<{ names: string[]; incomplete: string[]; leftovers: string[] }> => {
    await confirm();
    const [index, marks] = await Promise.all(WITNESSES.map((folder) => place.list(folder)));
    const entries = await place.list('removals');
    const names = [...entries.keys()].sort();
    const leftovers = [...new Set([...(index?.keys() ?? []), ...(marks?.keys() ?? [])])].filter((name) => !entries.has(name));
    await each(leftovers, 8, async (name) => { if (!(await wasForgotten(name, since))) throw new ClassifiedError('removal_log_damaged'); });
    return { names, incomplete: names.filter((name) => index?.has(name) !== true || marks?.has(name) !== true), leftovers };
  };
  const bearWitness = async (name: string, at: Date): Promise<void> => { await Promise.all(WITNESSES.map((folder) => vault.putJson(`${folder}/${name}`, { at: at.toISOString() }))); };
  const readThose = async (names: string[], since: Date): Promise<Map<string, Removal>> => {
    const found = new Map<string, Removal>();
    await each(names, 8, async (name) => {
      const one = await read(name).catch(notThere).catch(damaged);
      if (one) found.set(name, one);
      else if (!(await wasForgotten(name, since))) throw new ClassifiedError('removal_log_damaged');
    });
    return found;
  };

  return {
    begin: async () => {
      if (await isThere()) {
        if (!(await begun.known())) await begun.remember();
        return;
      }
      if (await begun.known()) throw new ClassifiedError('removal_log_missing');
      // Where backups or entries are, a log was: beginning a new one would hide that it is gone.
      const used = (await finishedBackups(vault)).length + (await place.list('removals')).size + (await Promise.all(WITNESSES.map((folder) => place.list(folder)))).reduce((sum, folder) => sum + folder.size, 0) > 0;
      if (!used) await vault.putJson(BEGINNING, { format: 1, instanceId: await mine(), begunAt: new Date().toISOString() });
      // Somebody else may have begun it, and written, since it was looked for.
      else await confirm();
      await begun.remember();
    },
    record: async (given) => {
      // One that could not be read again would make the whole log unreadable.
      if (!acceptable.safeParse(given).success) throw new Error('a removal that is not one of ours');
      const { removalId, workspaceId, wholeWorkspace, at } = given;
      const said: Removal = { removalId, workspaceId, recordIds: union(given.recordIds, []), mediaIds: union(given.mediaIds, []), wholeWorkspace, at };
      const name = nameOf(said);
      await confirm();
      await vault.putJson(`removals/${name}`, { ...said, at: at.toISOString() });
      await bearWitness(name, at);
      // The place may have gone, or been another one, while it was written. First the log, then what has to be in it.
      await confirm();
      await Promise.all([read(name), ...WITNESSES.map((folder) => vault.getJson(`${folder}/${name}`, witness))]).catch(damaged);
    },
    readAll: async (since = ALWAYS) => readThose((await look(since)).names, since),
    incomplete: async (since = ALWAYS) => (await look(since)).incomplete,
    repair: async (since = ALWAYS) => {
      const found = await readThose((await look(since)).incomplete, since);
      await each([...found], 8, ([name, { at }]) => bearWitness(name, at));
      return found.size;
    },
    forgetBefore: async (moment, go = () => Promise.resolve()) => {
      const { names, leftovers } = await look(moment);
      const old = [...(await readThose(names, moment))].filter(([, { at }]) => at < moment).map(([name]) => name);
      for (const name of [...leftovers, ...old]) {
        await go();
        // The entry last, so that a stop in between leaves it whole.
        for (const folder of WITNESSES) await place.remove(`${folder}/${name}`);
        await place.remove(`removals/${name}`);
      }
    },
  };
}

/** The entries of one removal as the one removal they are: nothing that any of them says is lost. */
export function joined(entries: Iterable<Removal>): Removal[] {
  const found = new Map<string, Removal>();
  for (const one of entries) {
    const other = found.get(one.removalId);
    found.set(one.removalId, !other ? one : {
      ...one,
      recordIds: union(other.recordIds, one.recordIds),
      mediaIds: union(other.mediaIds, one.mediaIds),
      wholeWorkspace: other.wholeWorkspace || one.wholeWorkspace,
      at: other.at < one.at ? other.at : one.at,
    });
  }
  return [...found.values()];
}

/** What a log says is gone, ready to be asked about one file. */
export function removedFiles(removals: Iterable<Removal>): (file: { workspaceId: string; mediaId: string; referenceId: string }) => boolean {
  const workspaces = new Set<string>();
  const ids = new Set<string>();
  for (const removal of removals) {
    if (removal.wholeWorkspace) workspaces.add(removal.workspaceId);
    for (const one of [...removal.recordIds, ...removal.mediaIds]) ids.add(`${removal.workspaceId}/${one}`);
  }
  return ({ workspaceId, mediaId, referenceId }) => workspaces.has(workspaceId) || ids.has(`${workspaceId}/${mediaId}`) || ids.has(`${workspaceId}/${referenceId}`);
}
