/**
 * The library page: what is open, sorted and searched for, and everything that floats on the canvas. The canvas draws
 * (./board), the store knows what is there (../lib/library/store.ts), and this file puts the two together.
 *
 * Nothing is kept in the browser: what is open stands in the address. Every name and description comes from the library, so
 * it is only ever set as text.
 */
import { groupAt, groupsOf, moveTo, sortName, sortsOf, type Group, type SortBy } from '../lib/board/groups.ts';
import type { Board, BoardFile, Change, PictureSize } from '../lib/board/model.ts';
import { addressOf, openIn, type Open } from '../lib/library/address.ts';
import { found } from '../lib/library/search.ts';
import { libraryServer, PATIENCE_MS, Unreachable, type Seen } from '../lib/library/server.ts';
import { createStore } from '../lib/library/store.ts';
import { DELETE_AT_ONCE } from '../lib/library/steps.ts';
import { deleted, deleting, doneTo, files as filesIn, filesStay, FINISHED, LABEL_THESE, LATER_TOO, NOT_FINISHED, number, OFFLINE, OFFLINE_DELETE, OLDEST_MISSING, refusal, someGone, takenBack, TOO_MANY, whatElse } from '../lib/library/words.ts';
import { filesLine } from '../lib/after-plan.ts';
import { accountApi, type Session } from '../lib/account.ts';
import { pageWith } from '../lib/sign-in.ts';
import { createPoller } from '../lib/start-flow.ts';
import { askOnce } from './agree.ts';
import { createStage, type Stage } from './board/stage.ts';
import { createCloseUp } from './library/close-up.ts';
import { ask, asking, button, choose, closeChoices, copy, el, nameForm, one, say, sayAloud, stopAsking } from './library/ui.ts';
import { createUploads } from './library/uploads.ts';

const canvas = one('[data-canvas]');
let open: Open = openIn(location.search);
/** What is chosen on the canvas, and by its id the area each was chosen in. */
let picked: BoardFile[] = [];
let pickedIn = new Map<string, string>();
/** The area the file up close was opened in, and before it those it has been moved to from there: with Undo it goes back through them. */
let areas: string[] = [];
/** The address before the file up close was opened is ours, so closing it is going back. */
let cameFromHere = false;

/** The ids that projects made here have been given. A list or a form that is open still knows them by the made-up ones. */
const given = new Map<string, string>();
const realId = (id: string) => given.get(id) ?? id;

const leave = (to: string) => location.replace(to);
let signingIn = false;
/** There, only the code says that files are missing. The browser does not ask whether to leave: staying would not bring them here. */
function toSignIn(): void {
  const code = uploads.missing ? 'uploads_missing' : undefined;
  signingIn = true;
  leave(`${pageWith('/login', code)}${code ? '&' : '?'}back=${encodeURIComponent(location.search)}`);
}
/** The server does not answer. */
let offline = false;
/** Something is gone from the library and not yet written down for the backups. */
let unfinished = false;
const server = libraryServer((input, init) => fetch(input, init));
const store = createStore(server, open.library, {
  changed(board) {
    const waiting = (board.removalsWaiting ?? 0) > 0;
    if (unfinished && !waiting && !board.afterPlan) say(FINISHED);
    unfinished = waiting;
    notice();
    draw();
  },
  refused(step, code, message, later) {
    say(refusal(step, code, message) + (later ? LATER_TOO : ''));
    if (step.kind === 'make') uploads.named(step.projectId);
    // Something else is true by now, so it is shown and asked anew.
    if (step.kind === 'delete') void askDelete(step.files.map((file) => file.referenceId));
    if (step.kind === 'drop') askRemove(step.projectId);
    // A form that is open for the next name shows what never was. The version it has may be somebody else's by now.
    if (step.kind === 'rename' && naming?.projectId === step.projectId) naming = { ...naming, expectedVersion: step.expectedVersion };
  },
  undone: (how, later) => say(takenBack(how) + (later ? LATER_TOO : ''), store.canUndo),
  sent(step) {
    if (step.kind !== 'delete') return;
    // Where backups are kept, the board that was read right after says whether it is written down for them.
    if (store.board.removalsWaiting === 0) say(deleted(step.files.length));
    void forget(step.files);
  },
  reachable(yes) {
    offline = !yes;
    notice();
  },
  signedOut: () => toSignIn(),
  // A server that knows no boards must not send anybody round in circles.
  missing: () => leave(open.library ? '/library' : '/start'),
  named(madeUp, projectId) {
    given.set(madeUp, projectId);
    uploads.named(madeUp, projectId);
    if (removing?.projectId === madeUp) removing = { projectId, says: '' };
    if (naming?.projectId === madeUp) naming = { ...naming, projectId };
    areas = areas.map(realId);
    // Without drawing: the board with the new id comes right after this.
    if (open.project !== madeUp) return;
    open = { ...open, project: projectId };
    history.replaceState(null, '', addressOf(open));
  },
});

/* What is open */
const sortKey = (sort: SortBy) => (sort.by === 'tag' ? `tag:${sort.category}` : sort.by);
function go(next: Partial<Open>, how: 'push' | 'replace' = 'push'): void {
  open = { ...open, ...next };
  history[`${how}State`](null, '', addressOf(open));
  draw();
}
addEventListener('popstate', () => {
  open = openIn(location.search);
  // The address of a step before may be from when the project had no id yet.
  if (open.project && given.has(open.project)) {
    open = { ...open, project: realId(open.project) };
    history.replaceState(null, '', addressOf(open));
  }
  cameFromHere = false;
  if (document.activeElement !== find) find.value = open.find;
  draw();
});

/** The board with what is on its way, the files of this project, and those of them that are searched for. */
interface Shown {
  board: Board;
  all: BoardFile[];
  files: BoardFile[];
  sorts: SortBy[];
  sort: SortBy;
}
function shown(): Shown {
  const board = uploads.with(store.board);
  const inside = (file: BoardFile) => !open.project || file.projectIds.includes(open.project);
  const all = open.project ? board.files.filter(inside) : board.files;
  const sorts = sortsOf(board, all);
  const files = open.find ? found(board, open.find).filter(inside) : all;
  return { board, all, files, sorts, sort: sorts.find((sort) => sortKey(sort) === open.sort) ?? sorts[0] ?? { by: 'character' } };
}

/** The library has older files than the board shows, so what is counted here is not the number of all. */
const someUnseen = () => store.board.fileCount > store.board.files.length;

function draw(): void {
  const { board, all, files, sorts, sort } = shown();
  if (!store.loaded) return;
  if (!board.workspaceId) return leave('/start');
  // A project or a file that is gone, or an old link to one.
  const gone = { ...(open.project && !board.projects.some((p) => p.projectId === open.project) && { project: undefined }), ...(open.file && !board.files.some((f) => f.referenceId === open.file) && { file: undefined }) };
  if (Object.keys(gone).length) return go(gone, 'replace');
  uploads.begin(store.board);
  const chosen = new Set(picked.map((file) => uploads.now(file.referenceId)));
  picked = chosen.size ? files.filter((file) => chosen.has(file.referenceId)) : [];
  const chosenIn = new Map([...pickedIn].map(([id, key]) => [uploads.now(id), key]));
  pickedIn = new Map(picked.map(({ referenceId }) => [referenceId, chosenIn.get(referenceId)!]));
  const fresh = groupsOf(board, files, sort).find((group) => group.kind === 'new')?.key;
  stage.show({ board, files, sort, keys: uploads.keys, busy: uploads.busy, ...(fresh && { beside: { key: fresh, element: labelThese } }) });
  drawPlaces(board);
  if (removing && asking()) askRemove(removing.projectId);
  drawSorts(sorts, sort);
  drawPicked();
  drawEmpty(board, all, files);
  drawCloseUp(board);
  one('[data-oldest]').textContent = someUnseen() ? OLDEST_MISSING(store.board.files.length, board.fileCount) : '';
}

/* Top left */
const places = one('[data-places]');
const projectForm = one<HTMLFormElement>('[data-project-form]');
const newProject = one('[data-new-project]');
/** The project that the form is open for, as it was then. */
let naming: { projectId: string; expectedVersion: number } | undefined;
const askName = nameForm(projectForm, (name) => {
  newProject.hidden = false;
  if (naming) {
    const { projectId, expectedVersion } = naming;
    if (store.board.projects.some((p) => p.projectId === projectId)) store.do({ kind: 'rename', name, projectId, expectedVersion });
    else say('That isn’t there any more, so nothing was changed.');
  }
  else {
    one('#places').hidePopover();
    go({ project: store.makeProject(name), find: '', file: undefined });
  }
});
newProject.addEventListener('click', () => {
  naming = undefined;
  newProject.hidden = true;
  askName();
});
one('#places').addEventListener('beforetoggle', () => {
  projectForm.hidden = true;
  newProject.hidden = false;
});
function drawPlaces(board: Board): void {
  const here = board.projects.find((p) => p.projectId === open.project);
  const name = here?.name ?? 'All files';
  one('[data-name]').textContent = name;
  one('[data-title]').textContent = name;
  document.title = `${name} · Model Me`;
  const counts = new Map<string, number>();
  for (const file of board.files) for (const id of file.projectIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  // Made anew only when something in it is different, so that the focus stays where it is.
  const says = JSON.stringify([open.project, board.fileCount, someUnseen(), board.projects, [...counts], board.workspaces]);
  if (places.dataset.says === says) return;
  places.dataset.says = says;
  const line = (text: string, count: number | undefined, project?: string) => {
    const pick = button('', () => (one('#places').hidePopover(), go({ project, find: '', file: undefined }), clearFind()), { className: 'line' });
    pick.append(el('span', { textContent: text }), el('i', { textContent: count === undefined ? '' : number(count) }));
    if (project === open.project) pick.setAttribute('aria-current', 'true');
    return pick;
  };
  places.replaceChildren(
    line('All files', board.fileCount),
    ...board.projects.map((p) => {
      const count = counts.get(p.projectId) ?? 0;
      const rename = button('Rename', () => ((naming = { projectId: p.projectId, expectedVersion: p.version }), (newProject.hidden = true), askName(p.name)), { ariaLabel: `Rename ${p.name}` });
      const remove = button('Remove', () => ((removing = undefined), askRemove(p.projectId)), { ariaLabel: `Remove ${p.name}` });
      return el('div', { className: 'project' }, line(p.name, someUnseen() ? undefined : count, p.projectId), el('span', {}, rename, remove));
    }),
  );
  const { workspaces } = board;
  one('[data-libraries]').replaceChildren(
    ...(workspaces.length > 1 ? [el('p', { className: 'quiet', textContent: 'Your libraries' })] : []),
    ...(workspaces.length > 1 ? workspaces.map((w, i) => {
      const link = el('a', { className: 'line', href: addressOf({ find: '', ...(i && { library: w.workspaceId }) }), textContent: w.name });
      if (w.workspaceId === board.workspaceId) link.setAttribute('aria-current', 'true');
      return link;
    }) : []),
  );
}
/** The question about a project that stands there, and what it was asked about. */
let removing: { projectId: string; says: string } | undefined;
/** Asked anew when something about the project is different, and answered only for what it says: the version goes along. */
function askRemove(projectId: string): void {
  const project = store.board.projects.find((p) => p.projectId === projectId);
  if (!project) {
    if (removing) stopAsking();
    return void (removing = undefined);
  }
  const { name, version } = project;
  const count = store.board.files.filter((file) => file.projectIds.includes(projectId)).length;
  const text = filesStay(count, someUnseen());
  const says = JSON.stringify([name, version, count, text]);
  if (removing?.says === says && asking()) return;
  removing = { projectId, says };
  // An answer about deleting that is still on its way is for a question that is gone.
  asked += 1;
  ask(`Remove the project ${name}?`, [text], 'Remove project', () => {
    removing = undefined;
    store.do({ kind: 'drop', projectId, expectedVersion: version, expectedFiles: count });
  });
}

/* Top right */
const find = one<HTMLInputElement>('[data-find]');
find.value = open.find;
const clearFind = () => (find.value = '');
find.addEventListener('input', () => {
  // One step back from a search, not one for each letter.
  go({ find: find.value, file: undefined }, open.find ? 'replace' : 'push');
});
const input = one<HTMLInputElement>('[data-files]');
// What this list leaves out matters: an iPhone then sends its HEIC pictures as JPEG.
input.accept = 'image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm,audio/mpeg,audio/wav,audio/mp4,.m4a';
const chooseFiles = () => input.click();
one('[data-upload]').addEventListener('click', chooseFiles);
input.addEventListener('change', () => {
  uploads.send([...input.files!], open.project);
  input.value = '';
});
/** The ways to the account and the plan are in the menu only where the service has those pages. It is asked when somebody is about to open it, or before, when the board says that they still have to be asked about the terms: the same answer has the texts. */
let menuAsked = false;
async function fillMenu(): Promise<void> {
  if (menuAsked) return;
  menuAsked = true;
  try {
    const api = accountApi((input, init) => fetch(input, init));
    const { accountPage, planPage, askTerms }: Session = await api.session();
    one('[data-to-account]').hidden = !accountPage;
    one('[data-to-plan]').hidden = !planPage;
    if (planPage) Object.assign(one<HTMLAnchorElement>('[data-to-plan]'), { href: '/plan', textContent: 'Plan and storage' });
    if (accountPage) one('[data-to-agents]').textContent = 'Agents and sign-in';
    // With newer texts the session is asked again. Without one the board notices by itself.
    askOnce(one('[data-notice]'), askTerms, api, () => ((menuAsked = false), void fillMenu()), (said) => said && say(said));
  } catch {
    // Without an answer the menu is what it is everywhere, and the next time asks again.
    menuAsked = false;
  }
}
for (const about of ['pointerenter', 'focus']) one('[popovertarget=more]').addEventListener(about, () => void fillMenu());
one('#more').addEventListener('beforetoggle', () => void fillMenu());
one('[data-sign-out]').addEventListener('click', () =>
  void fetch('/v1/account/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(PATIENCE_MS) }).then(
    (response) => (response.ok || response.status === 401 ? leave(pageWith('/login', 'signed_out')) : say('Signing out didn’t work. Please try again.')),
    () => say('Signing out didn’t work. Please try again.'),
  ),
);

/* Bottom */
const sortRow = one('[data-sorts]');
const pickedBar = one('[data-picked]');
const moreSorts = button('More', () => choose(moreSorts, sortButtons().filter((item) => item.hidden).map((item) => ({ text: item.textContent!, pick: () => item.click() }))));
const sortButtons = () => [...sortRow.querySelectorAll<HTMLButtonElement>('[data-sort]')];
function drawSorts(sorts: SortBy[], sort: SortBy): void {
  const keys = sorts.map(sortKey).join('\n');
  // The row stays as it is while its words do, so that it keeps its place and the focus.
  if (sortRow.dataset.keys !== keys) {
    sortRow.dataset.keys = keys;
    sortButtons().forEach((old) => old.remove());
    sortRow.append(...sorts.map((item) => button(sortName(item), () => go({ sort: sortKey(item) }), { data: { sort: sortKey(item) } })), moreSorts);
  }
  sortButtons().forEach((item) => item.setAttribute('aria-pressed', String(item.dataset.sort === sortKey(sort))));
  showSorts();
}
function showSorts(): void {
  const all = sortButtons();
  sortRow.hidden = all.length < 2 || picked.length > 0;
  if (!sortRow.hidden) fitSorts(all, all.find((item) => item.ariaPressed === 'true')!);
}
let fitted = '';
/** As many as there is room for, always the chosen one, and the others under More. On a phone the row scrolls. */
function fitSorts(all: HTMLButtonElement[], chosen: HTMLButtonElement): void {
  const phone = matchMedia('(max-width:700px)').matches;
  const now = [sortRow.dataset.keys, !phone && chosen.dataset.sort, innerWidth, document.fonts.status].join('\n');
  // Measuring costs a layout, so it is done only when something about it is different.
  if (fitted === now) return;
  fitted = now;
  for (const item of all) item.hidden = false;
  moreSorts.hidden = true;
  sortRow.style.removeProperty('--side');
  if (sortRow.scrollWidth <= sortRow.clientWidth) return;
  const edge = sortRow.getBoundingClientRect().left + sortRow.clientWidth;
  if (phone) {
    sortRow.scrollLeft = 0;
    // The last word in sight is cut somewhere in its middle, so that one sees that the row goes on. A little more or less room beside
    // each word does it, for the word at the edge or the one before, whichever takes less.
    const at = all.findIndex((item) => item.getBoundingClientRect().right > edge);
    const room = [at, at - 1].filter((i) => i > 0).map((i) => {
      const { left, width } = all[i]!.getBoundingClientRect();
      const seen = (edge - left) / width;
      const wanted = Math.max(0.35, Math.min(0.75, seen));
      return ((seen - wanted) * width) / (2 * i + 2 * wanted);
    });
    if (room.length) sortRow.style.setProperty('--side', `${13 + room.sort((a, b) => Math.abs(a) - Math.abs(b))[0]!}px`);
    if (all.indexOf(chosen) >= at) sortRow.scrollLeft = chosen.offsetLeft - 60;
    return;
  }
  const GAP = 4;
  moreSorts.hidden = false;
  const wide = (item: HTMLElement) => item.offsetWidth + GAP;
  const widths = new Map(all.map((item) => [item, wide(item)]));
  let room = edge - all[0]!.getBoundingClientRect().left - wide(moreSorts) - widths.get(chosen)! - 5;
  let full = false;
  const shown = all.filter((item) => {
    if (item === chosen) return true;
    full ||= widths.get(item)! > room;
    if (!full) room -= widths.get(item)!;
    return !full;
  });
  for (const item of all) item.hidden = !shown.includes(item);
}
addEventListener('resize', () => showSorts());
void document.fonts.ready.then(() => showSorts());
function drawPicked(): void {
  pickedBar.hidden = picked.length === 0;
  one('[data-count]').textContent = filesIn(picked.length);
}
const unpick = () => {
  picked = [];
  pickedIn = new Map();
  stage.select([]);
  draw();
};
const copyNames = (some: BoardFile[], tell?: (done: string) => void) => copy(some.map((file) => file.name).join('\n'), some.length === 1 ? 'Name copied. Your agent finds the file by it.' : `${number(some.length)} names copied. Your agent finds the files by them.`, tell);
one('[data-copy-names]').addEventListener('click', () => void copyNames(picked));
let explained = false;
/** The button on the picture shows by itself that it copied, so what a name is good for is worth reading once in a visit. On a phone, or by the keyboard, there is no such button. */
const copyOnCanvas = (some: BoardFile[]) =>
  copyNames(some, (done) => {
    const shows = canvas.querySelector('.board-copy')?.getClientRects().length;
    (explained && shows ? sayAloud : say)(done);
    explained = true;
  });
one('[data-to-project]').addEventListener('click', ({ currentTarget }) => addToProject(picked, currentTarget as HTMLElement));
one('[data-to-area]').addEventListener('click', ({ currentTarget }) => moveBy(picked, currentTarget as HTMLElement, (file) => pickedIn.get(file.referenceId)));
one('[data-delete]').addEventListener('click', () => askDelete(idsOf(picked), picked.filter(uploads.has).length));
one('[data-unpick]').addEventListener('click', unpick);
one('[data-zoom=in]').addEventListener('click', () => stage.zoomBy(1.25));
one('[data-zoom=out]').addEventListener('click', () => stage.zoomBy(0.8));
one('[data-zoom=fit]').addEventListener('click', () => stage.fit());
const undo = () => {
  // What a list that is open was asked about is another thing afterwards.
  closeChoices();
  const how = store.undo();
  say(how ? takenBack(how) : 'There is nothing to undo.', store.canUndo);
};
one('[data-undo]').addEventListener('click', undo);
/** What holds for a while. That the server does not answer comes first: it is why nothing else is known. */
function notice(): void {
  const box = one('[data-notice]');
  const text = offline ? OFFLINE : (filesLine(store.board.afterPlan) ?? (unfinished ? NOT_FINISHED : ''));
  if (box.textContent !== text) box.textContent = text;
  box.hidden = !text;
}

/* What can be done with files */
/**
 * Moves files, each out of the area it was in when the person began: that is what they meant. They are found again by their ids, and one that
 * somebody else has taken out of that area since stays as it is.
 */
function move(chosenIn: Map<string, string>, to: Group, how: 'move' | 'add', sort: SortBy): boolean {
  const board = uploads.with(store.board);
  const goal = groupAt(board, board.files, sort, realId(to.key));
  const files = new Map(board.files.map((file) => [file.referenceId, file]));
  const holds = new Map(groupsOf(board, board.files, sort).map((group) => [group.key, { group, ids: new Set(group.files.map((file) => file.referenceId)) }]));
  const leaving = new Map<Group, BoardFile[]>();
  let [kept, gone] = [0, 0];
  for (const [id, key] of chosenIn) {
    const file = files.get(uploads.now(id));
    const from = holds.get(realId(key));
    if (!file || !goal) gone += 1;
    else if (!from?.ids.has(file.referenceId)) kept += 1;
    else leaving.set(from.group, [...(leaving.get(from.group) ?? []), file]);
  }
  const [changes, back, left]: [Change[], Change[], Group[]] = [[], [], []];
  let count = 0;
  for (const [from, all] of leaving) {
    // One that is still on its way gets its label when it is there.
    const local = all.filter((file) => uploads.has(file));
    uploads.label(local, { sort, to: goal!.key });
    const step = moveTo(store.board, all.filter((file) => !uploads.has(file)), sort, from, goal!, how);
    changes.push(...(step?.changes ?? []));
    back.push(...(step?.undo ?? []));
    const moved = local.length + (step?.changes.length ?? 0);
    count += moved;
    if (moved) left.push(from);
  }
  if (changes.length && !store.change(changes, back)) return false;
  const done = `${filesIn(count)} ${how === 'add' ? 'added' : 'moved'}${how === 'move' && left.length === 1 ? ` from ${left[0]!.name}` : ''} to ${goal?.name}.`;
  if (count + kept + gone) say(doneTo(done, how === 'add' ? 'added' : 'moved', { count, kept, gone }), changes.length > 0);
  return count > 0;
}
function moveBy(some: BoardFile[], beside: HTMLElement, chosenIn: (file: BoardFile) => string | undefined, then = (_to: string) => {}): void {
  const { board, files, sort } = shown();
  const groups = groupsOf(board, files, sort);
  const targets = groups.filter((group) => group.takes && some.some((file) => !group.files.includes(file)));
  if (!targets.length) return say(sort.by === 'media' ? 'What a file is can’t be changed. Sort by something else first.' : 'There is no other area here.');
  const areaOf = (file: BoardFile) => {
    const holding = groups.filter((group) => group.files.includes(file));
    return (holding.find((group) => group.key === chosenIn(file)) ?? holding[0])?.key ?? '';
  };
  const from = new Map(some.map((file) => [file.referenceId, areaOf(file)]));
  choose(beside, targets.map((to) => ({ text: to.name, pick: () => void (move(from, to, 'move', sort) && then(realId(to.key))) })));
}
function addToProject(some: BoardFile[], beside: HTMLElement): void {
  const ids = some.map((file) => file.referenceId);
  const add = (madeUp: string) => {
    const projectId = realId(madeUp);
    const project = store.board.projects.find((p) => p.projectId === projectId);
    const there = new Map(uploads.with(store.board).files.map((file) => [file.referenceId, file]));
    const files = ids.flatMap((id) => there.get(uploads.now(id)) ?? []);
    const saved = files.filter((file) => !uploads.has(file));
    if (!project || !files.length) return say(doneTo('', 'added', { count: 0, gone: ids.length }));
    const missing = saved.filter((file) => !file.projectIds.includes(projectId));
    const change = (projects: Change['projects'], ahead: number) => missing.map((file) => ({ referenceId: file.referenceId, expectedVersion: file.version + ahead, projects }));
    if (missing.length && !store.change(change({ add: [projectId] }, 0), change({ remove: [projectId] }, 1))) return;
    const done = missing.length ? `${filesIn(missing.length)} added to ${project.name}.` : `${saved.length === 1 ? 'It is' : 'They are'} in ${project.name} already.`;
    say(doneTo(done, 'added', { count: saved.length, gone: ids.length - files.length, coming: files.length - saved.length }), missing.length > 0);
  };
  const form = projectForm.cloneNode(true) as HTMLFormElement;
  form.querySelector('label')!.htmlFor = form.querySelector('input')!.id = 'other-project-name';
  const askFor = nameForm(form, (name) => (closeChoices(), add(store.makeProject(name))));
  const make = button('New project', () => ((make.hidden = true), askFor()), { className: 'line' });
  choose(beside, store.board.projects.map((p) => ({ text: p.name, pick: () => add(p.projectId) })), el('div', {}, make, form));
}
const idsOf = (some: BoardFile[]) => some.filter((file) => !uploads.has(file)).map((file) => file.referenceId);
/** The question stands there at once. What else changes comes from the server, and only then can it be answered with yes. */
async function askDelete(ids: string[], coming = 0): Promise<void> {
  removing = undefined;
  const stays = coming ? [doneTo('', 'deleted', { count: 0, coming })] : [];
  if (!ids.length) return say(stays.join());
  if (ids.length > DELETE_AT_ONCE) return say(TOO_MANY);
  const titleOf = (count: number) => `Delete ${ids.length === 1 ? 'this file' : filesIn(count)} for good?`;
  const title = titleOf(ids.length);
  const NO_UNDO = 'There is no undo.';
  ask(title, [...stays, NO_UNDO], 'Delete for good');
  const about = (asked += 1);
  const found = await store.removal(ids).catch((error: unknown) => (error instanceof Unreachable ? OFFLINE_DELETE : toSignIn()));
  // Answered with no meanwhile, or asked about something else.
  if (!asking() || about !== asked || found === undefined) return;
  if (typeof found === 'string') return ask(title, [...stays, NO_UNDO, found], 'Delete for good');
  if (!found) return stopAsking();
  const [left, gone] = [found.files.length, ids.length - found.files.length];
  ask(titleOf(left), [...(gone ? [someGone(gone, ids.length)] : []), ...stays, NO_UNDO, ...whatElse(found.removal)], 'Delete for good', () => {
    if (open.file && ids.includes(open.file)) close();
    unpick();
    store.do({ kind: 'delete', files: found.files, seen: found.removal.seen });
    say((store.board.removalsWaiting === undefined ? deleted : deleting)(found.files.length));
  });
}
let asked = 0;
/** This browser keeps pictures for a day. Asking anew for ones that are gone makes it let go of them. */
async function forget(files: Seen[]): Promise<void> {
  const addresses = files.flatMap(({ referenceId }) => ['tiny', 'small', 'large', 'original'].map((what) => address({ referenceId }, what)));
  const next = async (): Promise<void> => {
    const url = addresses.pop();
    if (!url) return;
    await fetch(url, { cache: 'reload' }).catch(() => undefined);
    return next();
  };
  await Promise.all(Array.from({ length: 4 }, next));
}

/* The canvas */
/** Beside the name of New. The canvas puts it there. */
const labelThese = button('Ask your agent to label these', () => void copy(LABEL_THESE, 'Copied. Paste it to your agent.'), { className: 'line-button label-these', title: 'Copies a request you can paste to your agent' });
const picture = (file: BoardFile, size: PictureSize): string | null => {
  const local = uploads.pictureOf(file);
  if (local !== undefined) return local;
  // A video that has none yet needs a still from this browser first.
  const none = file.picture === 'none' || (file.picture === 'not_yet' && file.mediaType === 'video');
  return none ? null : address(file, size);
};
const address = (file: { referenceId: string }, what: string) => `/v1/workspaces/${store.board.workspaceId}/files/${file.referenceId}/${what}`;
const uploads = createUploads({ store, address, changed: () => draw(), progress: (key, part) => stage.progress(key, part) });
const stage: Stage = createStage({
  host: canvas,
  picture,
  play: (file) => (file.mediaType === 'image' || uploads.has(file) ? null : address(file, 'original')),
  onOpen(file, group) {
    if (uploads.has(file)) return;
    areas = [group.key];
    go({ file: file.referenceId });
    cameFromHere = true;
  },
  onMove: (_some, _from, to, how, areas) => void move(areas, to, how, shown().sort),
  onDropFiles: (some, group) => uploads.send(some, open.project, group ? { sort: shown().sort, to: realId(group.key) } : undefined),
  onCopy: copyOnCanvas,
  onSelect(some, chosenIn) {
    picked = some;
    pickedIn = chosenIn;
    drawPicked();
    showSorts();
  },
  onZoom: () => {},
  onSeen: (some) => uploads.seen(some),
});

/* One file up close */
const closeUp = createCloseUp({
  picture,
  original: (file) => address(file, 'original'),
  rectOf: (id) => stage.rectOf(id),
  close,
  step(by) {
    const group = groupUpClose();
    if (!group) return;
    const at = group.files.findIndex((file) => file.referenceId === open.file);
    const next = group.files[at + by];
    if (next && !uploads.has(next)) go({ file: next.referenceId }, 'replace');
  },
  addToProject: (file, beside) => addToProject([file], beside),
  move: (file, beside) => moveBy([file], beside, () => groupUpClose()?.key, (to) => (areas = [to, ...areas])),
  delete: (file) => askDelete(idsOf([file])),
});
function groupUpClose(): Group | undefined {
  const { board, files, sort } = shown();
  const holding = groupsOf(board, files, sort).filter((group) => group.files.some((file) => file.referenceId === open.file));
  return areas.flatMap((key) => holding.find((group) => group.key === key) ?? [])[0] ?? holding[0];
}
function drawCloseUp(board: Board): void {
  const file = open.file ? board.files.find((f) => f.referenceId === open.file) : undefined;
  if (file) return closeUp.show(board, file);
  if (closeUp.id) void closeUp.hide().then((id) => id && stage.focus(id));
}
function close(): void {
  if (!cameFromHere) return go({ file: undefined }, 'replace');
  open = { ...open, file: undefined };
  draw();
  history.back();
}

/* When there is nothing */
const empty = one('[data-empty]');
function drawEmpty(board: Board, all: BoardFile[], files: BoardFile[]): void {
  const project = board.projects.find((p) => p.projectId === open.project);
  const upload = () => button('Upload', chooseFiles, { className: 'black' });
  const what = files.length ? '' : all.length ? `find:${open.find}` : project ? `project:${project.name}:${someUnseen() ? store.board.files.length : ''}` : 'library';
  empty.hidden = !what;
  if (empty.dataset.shows === what) return;
  empty.dataset.shows = what;
  if (!what) return;
  if (all.length) return empty.replaceChildren(el('p', { className: 'large' }, 'Nothing here for “', el('bdi', { textContent: open.find }), '”.'), button('Clear the search', () => (clearFind(), go({ find: '' })), { className: 'line-button' }));
  if (project) return empty.replaceChildren(el('p', { className: 'large', textContent: someUnseen() ? `None of the newest ${filesIn(store.board.files.length)} is in ${project.name}.` : `Nothing in ${project.name} yet.` }), el('p', { textContent: 'Drop files here, or choose some under All files and press Add to project.' }), upload());
  empty.replaceChildren(el('p', { className: 'large', textContent: 'Drop pictures, videos and voices here.' }), upload(), el('p', {}, 'Or ', el('a', { href: '/start', textContent: 'connect your agent' }), ' and ask it to save them.'));
}

/* Files dropped on a bar are meant for the board. Without this the browser would leave the page and open them. */
addEventListener('dragover', (event) => event.dataTransfer?.types.includes('Files') && event.preventDefault());
addEventListener('drop', (event) => {
  if (event.defaultPrevented || !event.dataTransfer?.files.length) return;
  event.preventDefault();
  uploads.send([...event.dataTransfer.files], open.project);
});

/* Keys, and leaving */
addEventListener('keydown', (event) => {
  const typing = event.target instanceof HTMLInputElement;
  if (event.key === '/' && !typing && !closeUp.id) {
    event.preventDefault();
    find.focus();
    find.select();
  } else if (event.key.toLowerCase() === 'z' && (event.metaKey || event.ctrlKey) && !event.shiftKey && !typing) {
    event.preventDefault();
    // Behind a question nobody sees what goes back.
    if (!asking()) undo();
  } else if (event.key === 'Escape' && event.target === find) {
    clearFind();
    if (open.find) go({ find: '' });
    find.blur();
  }
});
addEventListener('beforeunload', (event) => {
  if (!signingIn && (store.waiting || uploads.sending)) event.preventDefault();
});
// The browser may show the page as it was left, for whoever is signed in by now.
addEventListener('pageshow', ({ persisted }) => {
  if (persisted) location.reload();
});

if (document.documentElement.dataset.account !== 'open') leave('/start');
else {
  const EVERY = 4000;
  const poller = createPoller(store.refresh, EVERY);
  const watch = () => (document.visibilityState === 'visible' ? poller.start() : poller.stop());
  document.addEventListener('visibilitychange', watch);
  // The first read is the one the head has begun, so it is asked for even when the page opens in the background.
  // It is news for a while, and the pictures come next.
  void store.refresh().then(() => {
    if (store.board.askTerms) void fillMenu();
    setTimeout(watch, EVERY);
  });
}
