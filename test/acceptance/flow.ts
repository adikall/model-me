import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { agentProgram } from '../support/agent-client.ts';

/**
 * The acceptance walk-through for a first usable private library, written once and run two
 * ways: in-process by the integration tests, and against a clean Compose installation by
 * `npm run acceptance:compose`. It uses only what a real owner and real agents have: the
 * account API with a cookie, the official MCP client with an agent key and connected by signing
 * in, the file command, and the curl commands an agent is given.
 *
 * The media are generated test patterns and tones (test/fixtures/media).
 */
export interface AcceptanceOptions {
  /** Where the service answers, e.g. http://127.0.0.1:8787. */
  baseUrl: string;
  /** Runs the owner's setup command and returns its output. Not needed with `sessionCookie`. */
  setupCommand?: () => Promise<string>;
  /** The email address and the password of the owner: of the account that is there, or else of the one to make. */
  owner?: { email: string; password: string };
  /**
   * The cookie of a browser that is already signed in, as `name=value`, for an installation
   * that signs in with Google or GitHub. The session is signed out at the end. Never printed.
   */
  sessionCookie?: string;
  /** Receives the transcript, one line at a time. */
  log?: (line: string) => void;
}

/** Made up, and only ever used on an installation that is thrown away. */
const MADE_UP_OWNER = { email: 'acceptance@example.test', password: 'six quiet lanterns over water' };

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FILE_COMMAND = join(ROOT, 'bin', 'model-me-file');
const fixture = (name: string): string => join(ROOT, 'test', 'fixtures', 'media', name);

type Json = Record<string, unknown>;
interface Reference {
  referenceId: string; mediaType: string; format: string; width: number | null; height: number | null; durationMs: number | null;
  sizeBytes: number; origin: string; description: string; version: number; scene: { sceneId: string; name: string } | null;
  tags: { category: string; value: string }[];
  characters: { characterId: string; name: string; role: string; tags: { category: string; value: string }[] }[];
}
interface Failure { ok: false; error: { code: string; message: string; issues?: { path: string; message: string }[] } }

const sha256 = async (path: string): Promise<string> => createHash('sha256').update(await readFile(path)).digest('hex');

function fileCommand(baseUrl: string, key: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // The key travels in the environment of the command, never in its arguments.
    execFile(FILE_COMMAND, args, { env: { PATH: process.env.PATH, MODEL_ME_URL: baseUrl, MODEL_ME_KEY: key } }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

/** Runs a command an agent was given, as it was given, in `folder`. */
/** What a search shows of the file that was saved last. */
async function newest(who: { call: <T>(tool: string, args?: Json) => Promise<T> }, referenceId: string | undefined): Promise<Reference> {
  const [reference] = (await who.call<{ references: Reference[] }>('library_search', { limit: 1 })).references;
  assert.ok(reference && reference.referenceId === referenceId);
  return reference;
}
const shell = (command: string, folder: string): Promise<{ code: number; stdout: string }> =>
  new Promise((resolve) => {
    execFile('sh', ['-c', command], { cwd: folder }, (error, stdout) => { resolve({ code: error ? 1 : 0, stdout }); });
  });

/** One agent: the official MCP client, authenticated with nothing but its key or by its own sign-in. */
async function agent(baseUrl: string, credential: string | (() => StreamableHTTPClientTransport), name: string) {
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(typeof credential === 'function' ? credential() : new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${credential}` } } }));
  let counter = 0;
  return {
    tools: async () => (await client.listTools()).tools.map((tool) => tool.name),
    /** Calls a tool and returns its structured result, failing the test on an error result. */
    call: async <T = Json>(tool: string, args: Json = {}): Promise<T> => {
      const result = await client.callTool({ name: tool, arguments: args });
      const text = (result.content as { type: string; text: string }[])[0]?.text ?? '';
      assert.notEqual(result.isError, true, `${tool} failed: ${text}`);
      return result.structuredContent as T;
    },
    /** Calls a tool that is expected to be refused and returns the failure envelope. */
    refused: async (tool: string, args: Json = {}): Promise<Failure> => {
      const result = await client.callTool({ name: tool, arguments: args });
      assert.equal(result.isError, true, `${tool} was expected to be refused`);
      return JSON.parse((result.content as { type: string; text: string }[])[0]?.text ?? '{}') as Failure;
    },
    key: () => `${name}:${Date.now().toString(36)}:${String((counter += 1)).padStart(6, '0')}`,
    close: () => client.close(),
  };
}

export async function runAcceptance(options: AcceptanceOptions): Promise<void> {
  const { baseUrl, owner = MADE_UP_OWNER } = options;
  const log = options.log ?? (() => undefined);
  const step = (title: string): void => { log(`\n== ${title}`); };
  const work = await mkdtemp(join(tmpdir(), 'model-me-acceptance-'));

  // The owner's browser: same-origin JSON requests that keep the session cookie.
  let cookie = '';
  const browser = async (method: 'GET' | 'POST', path: string, body?: Json): Promise<{ status: number; body: Json; setCookie: string[] }> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { origin: baseUrl, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    const setCookie = response.headers.getSetCookie();
    if (setCookie.length > 0) cookie = setCookie.map((item) => item.split(';')[0] ?? '').filter((item) => !item.endsWith('=')).join('; ');
    return { status: response.status, body: (await response.json()) as Json, setCookie };
  };

  try {
    // ── 1 ────────────────────────────────────────────────────────────────────────────────
    const { setupCommand } = options;
    if (options.sessionCookie !== undefined) {
      step('1. The owner is signed in already, with Google or GitHub');
      cookie = options.sessionCookie;
      const session = (await browser('GET', '/v1/account/session')).body as { signedIn: boolean; signInWith: string[] };
      assert.equal(session.signedIn, true, 'the session cookie is not signed in here');
      log(`signed in (cookie not shown); ways in here: ${session.signInWith.join(', ')}`);
    } else if ((await browser('GET', '/v1/account/session')).body.firstTime === false) {
      step('1. The owner has an account, and signs in with the email address and the password');
      assert.equal((await browser('POST', '/api/auth/sign-in/email', owner)).status, 200);
      log('POST /api/auth/sign-in/email → 200 (neither is shown)');
    } else {
      assert.ok(setupCommand, 'a setup command or a session cookie is needed');
      step('1. The owner runs one command, opens its link, and makes the account with an email address and a password');
      assert.deepEqual((await browser('GET', '/v1/account/session')).body, { signedIn: false, workspaces: [], signInWith: ['password'], firstTime: true });
      const printed = await setupCommand();
      const code = /\/login#code=([0-9A-Z-]{23})$/m.exec(printed)?.[1];
      assert.ok(code, 'the setup command prints a link');
      log('setup command printed a link (not shown) that is good for 15 minutes');
      const wrong = await browser('POST', '/v1/account/setup', { setupCode: 'AAAAA-AAAAA-AAAAA-AAAAA', ...owner });
      assert.deepEqual([wrong.status, (wrong.body.error as { code: string }).code], [401, 'invalid_setup_code']);
      log(`a wrong code           → ${wrong.status} invalid_setup_code`);
      const open = await browser('POST', '/api/auth/sign-up/email', { name: 'Stranger', ...owner });
      assert.equal(open.status, 404);
      log(`the library's own sign-up → ${open.status}: nobody makes an account without the code`);
      const made = await browser('POST', '/v1/account/setup', { setupCode: code, ...owner });
      assert.equal(made.status, 200);
      assert.deepEqual(made.body, { signedIn: true, workspaces: [], url: '/library' });
      const sessionCookie = made.setCookie.find((item) => /session_token=/.test(item)) ?? '';
      assert.match(sessionCookie, /HttpOnly/i);
      assert.match(sessionCookie, /SameSite=Lax/i);
      log(`POST /v1/account/setup → ${made.status} ${JSON.stringify(made.body)}  (cookie: HttpOnly, SameSite=Lax)`);
      assert.notEqual((await browser('POST', '/v1/account/setup', { setupCode: code, ...owner })).status, 200, 'a setup code works once');
      log('the same code again    → refused (single use)');

      assert.equal((await browser('POST', '/v1/account/sign-out')).status, 200);
      const guess = await browser('POST', '/api/auth/sign-in/email', { ...owner, password: 'not the password at all' });
      assert.deepEqual([guess.status, (guess.body.error as { code: string }).code], [401, 'wrong_password']);
      const back = await browser('POST', '/api/auth/sign-in/email', owner);
      assert.deepEqual([back.status, back.body], [200, { url: '/library' }]);
      log(`signed out; a wrong password → ${guess.status} wrong_password; the right one → ${back.status}`);
    }

    // ── 2 ────────────────────────────────────────────────────────────────────────────────
    step('2. He creates a workspace and an agent key');
    const workspace = (await browser('POST', '/v1/workspaces', { name: 'Studio' })).body as { workspaceId: string; name: string };
    assert.match(workspace.workspaceId, /^wsp_/);
    log(`POST /v1/workspaces    → ${JSON.stringify(workspace)}`);
    const createAgent = async (workspaceId: string, name: string) => {
      const created = await browser('POST', '/v1/agents', { workspaceId, name });
      assert.equal(created.status, 200);
      const body = created.body as { agentId: string; name: string; mcpUrl: string; key: string; scopes: string[] };
      assert.match(body.key, /^mmk_[A-Za-z0-9_-]{43}$/);
      assert.match(body.mcpUrl, /\/mcp$/);
      log(`POST /v1/agents        → ${JSON.stringify({ ...body, key: 'mmk_… (shown once)' })}`);
      return body;
    };
    const saverKey = await createAgent(workspace.workspaceId, 'Saver');
    const finderKey = await createAgent(workspace.workspaceId, 'Finder');
    const other = (await browser('POST', '/v1/workspaces', { name: 'Someone else’s project' })).body as { workspaceId: string };
    const outsiderKey = await createAgent(other.workspaceId, 'Outsider');
    // Agents use the address they were handed, which need not be the browser's.
    const agentUrl = saverKey.mcpUrl.replace(/\/mcp$/, '');
    const listed = await browser('GET', `/v1/agents?workspaceId=${workspace.workspaceId}`);
    assert.ok(!JSON.stringify(listed.body).includes('mmk_'), 'the agent list never contains a key');

    // ── 3 ────────────────────────────────────────────────────────────────────────────────
    step('3. An agent using only MCP plus the file command saves Mina');
    const saver = await agent(agentUrl, saverKey.key, 'saver');
    log(`tools/list             → ${(await saver.tools()).join(', ')}`);
    const status = await saver.call<{ ready: boolean; authenticated: boolean; scopes: string[] }>('service_status');
    assert.deepEqual([status.ready, status.authenticated, status.scopes], [true, true, ['library:read', 'library:write']]);

    const defined = await saver.call<{ outcome: string; character: { characterId: string; name: string } }>('character_define', { mutationKey: saver.key(), name: 'Mina' });
    assert.equal(defined.outcome, 'created');
    const mina = defined.character.characterId;
    log(`character_define Mina  → ${mina}`);
    const shoot = (await saver.call<{ scene: { sceneId: string; version: number } }>('scene_define', { mutationKey: saver.key(), name: 'Rooftop at dusk' })).scene;

    const noBridge = await saver.call<{ outcome: string; nextStep: string }>('reference_save', { mutationKey: saver.key(), files: [{ name: 'face.jpg', origin: 'captured', characters: [{ characterId: mina }] }] });
    assert.equal(noBridge.outcome, 'file_bridge_required');
    log(`reference_save without an upload → ${noBridge.outcome}; next step: ${noBridge.nextStep}`);

    const save = async (file: string, args: Json): Promise<{ reference: Reference; notice: string | null; defaultedRoles: string[] }> => {
      const uploaded = await fileCommand(agentUrl, saverKey.key, ['upload', fixture(file)]);
      assert.equal(uploaded.code, 0, uploaded.stderr);
      const upload = /^arrived \S+\nupload (upl_[0-9a-z]{26})$/.exec(uploaded.stdout)?.[1];
      assert.ok(upload, 'the file command prints what arrived and the upload id');
      const saved = await saver.call<{ outcome: string; files: { referenceId: string; defaultedRoles: string[] }[]; notice: string | null }>('reference_save', { mutationKey: saver.key(), upload, files: [{ name: file, ...args }] });
      assert.equal(saved.outcome, 'saved');
      const reference = await newest(saver, saved.files[0]?.referenceId);
      const size = reference.width === null ? (reference.durationMs === null ? '' : `, ${reference.durationMs} ms`) : `, ${reference.width}x${reference.height}${reference.durationMs === null ? '' : `, ${reference.durationMs} ms`}`;
      log(`upload ${file.padEnd(10)} + reference_save → ${reference.referenceId} ${reference.mediaType}/${reference.format}${size}, role ${reference.characters[0]?.role ?? '-'}`);
      return { reference, notice: saved.notice, defaultedRoles: saved.files[0]?.defaultedRoles ?? [] };
    };
    const face = await save('face.jpg', {
      origin: 'captured',
      description: 'Mina, front-facing portrait, neutral expression.',
      tags: [{ category: 'shot type', value: 'portrait' }],
      characters: [{ characterId: mina, role: 'primary_identity', tags: [{ category: 'hair', value: 'shoulder length' }, { category: 'view', value: 'front' }] }],
    });
    const side = await save('side.png', {
      origin: 'captured',
      description: 'Mina, side profile, same session as the portrait.',
      characters: [{ characterId: mina, role: 'primary_identity', tags: [{ category: 'view', value: 'side' }] }],
    });
    const voice = await save('voice.wav', {
      origin: 'captured',
      description: 'Mina reading two sentences.',
      tags: [{ category: 'language', value: 'french' }],
      characters: [{ characterId: mina, role: 'primary_identity' }],
    });
    const still = await save('still.webp', {
      origin: 'generated',
      description: 'Mina on the rooftop, wide shot.',
      tags: [{ category: 'lighting', value: 'dusk' }],
      characters: [{ characterId: mina, role: 'secondary_context', tags: [{ category: 'outfit', value: 'cream dress' }] }],
      sceneId: shoot.sceneId,
    });
    const video = await save('clip.mp4', {
      origin: 'generated',
      description: 'Mina turns towards the camera on the rooftop.',
      tags: [{ category: 'Lighting', value: 'Dusk' }],
      characters: [{ characterId: mina, tags: [{ category: 'outfit', value: 'cream  dress' }] }],
      sceneId: shoot.sceneId,
    });
    assert.deepEqual(
      [face.reference.format, side.reference.format, voice.reference.format, still.reference.format, video.reference.format],
      ['jpeg', 'png', 'wav', 'webp', 'mp4'],
      'the type comes from the content',
    );
    assert.deepEqual([face.reference.width, face.reference.height, side.reference.width, side.reference.height], [320, 400, 240, 320]);
    assert.equal(video.reference.characters[0]?.role, 'secondary_context', 'a role left out is secondary, never identity');
    assert.match(video.notice ?? '', /^Where a role was left out/);
    assert.deepEqual(video.reference.characters[0].tags, [{ category: 'outfit', value: 'cream dress' }], 'tags are stored in one spelling');
    log(`the role left out on clip.mp4 → "${video.notice ?? ''}"`);
    const anchored = await saver.call<{ scene: { anchorReferenceId: string } }>('scene_anchor_set', {
      sceneId: shoot.sceneId,
      expectedVersion: shoot.version,
      mutationKey: saver.key(),
      referenceId: still.reference.referenceId,
    });
    assert.equal(anchored.scene.anchorReferenceId, still.reference.referenceId);
    const terms = await saver.call<{ categories: { category: string; values: { value: string; count: number }[] }[] }>('tags_in_use', { characterId: mina });
    assert.deepEqual(terms.categories.find((item) => item.category === 'outfit')?.values, [{ value: 'cream dress', count: 2 }]);
    log(`tags_in_use for Mina   → ${terms.categories.map((item) => `${item.category}: ${item.values.map((value) => `${value.value} (${value.count})`).join(', ')}`).join('; ')}`);
    const refusedType = await fileCommand(agentUrl, saverKey.key, ['upload', join(ROOT, 'package.json')]);
    assert.equal(refusedType.code, 1);
    assert.match(refusedType.stderr, /unsupported_file_type/);
    log(`upload of a file that is not media → refused: unsupported_file_type`);

    // ── 4 ────────────────────────────────────────────────────────────────────────────────
    step('4. A separate fresh agent with a different key, knowing only the name Mina, finds and downloads the side photo');
    const finder = await agent(agentUrl, finderKey.key, 'finder');
    const found = await finder.call<{ characters: { characterId: string; name: string }[]; references: Reference[] }>('library_search', { query: 'Mina side' });
    assert.deepEqual(found.characters.map((item) => item.name), ['Mina']);
    assert.equal(found.references.length, 1, 'exactly the side photo matches both words');
    const [photo] = found.references;
    assert.ok(photo);
    assert.equal(photo.referenceId, side.reference.referenceId);
    assert.deepEqual([photo.mediaType, photo.format, photo.origin, photo.description], ['image', 'png', 'captured', 'Mina, side profile, same session as the portrait.']);
    log(`library_search "Mina side" → 1 reference: ${photo.referenceId} "${photo.description}" ${JSON.stringify(photo.characters[0]?.tags)}`);
    const downloaded = join(work, 'mina-side.png');
    const fetched = await fileCommand(agentUrl, finderKey.key, ['download', photo.referenceId, downloaded]);
    assert.equal(fetched.code, 0, fetched.stderr);
    const [original, copy] = [await sha256(fixture('side.png')), await sha256(downloaded)];
    assert.equal(copy, original, 'the downloaded bytes are the uploaded bytes');
    log(`model-me-file download → ${fetched.stdout.replace(work, '<tmp>')}`);
    log(`sha256 uploaded   ${original}`);
    log(`sha256 downloaded ${copy}  (match)`);
    const ranged = await fetch(`${agentUrl}/v1/files/references/${photo.referenceId}`, { headers: { authorization: `Bearer ${finderKey.key}`, range: 'bytes=0-7' } });
    assert.equal(ranged.status, 206);
    assert.equal(Buffer.from(await ranged.arrayBuffer()).toString('latin1'), '\x89PNG\r\n\x1a\n');
    log(`Range: bytes=0-7       → ${ranged.status} ${ranged.headers.get('content-range') ?? ''}`);

    // ── 5 ────────────────────────────────────────────────────────────────────────────────
    step('5. Continuing a scene returns identity, that scene’s anchor and the previous frame; a new shoot returns identity only');
    type Retrieved = { outcome: string; characters: { name: string; identity: Reference[] }[]; scene: { sceneId: string; anchor: Reference | null; previousFrame: Reference | null } | null };
    const byName = { characters: [{ by: 'name', name: 'Mina' }] };
    const continued = await finder.call<Retrieved>('reference_retrieve', { ...byName, intent: { kind: 'continue_scene', sceneId: shoot.sceneId } });
    const identityIds = [face, side, voice].map((item) => item.reference.referenceId).sort();
    assert.deepEqual(continued.characters[0]?.identity.map((item) => item.referenceId).sort(), identityIds);
    assert.equal(continued.scene?.anchor?.referenceId, still.reference.referenceId);
    assert.equal(continued.scene.previousFrame?.referenceId, video.reference.referenceId);
    log(`continue_scene → identity: ${continued.characters[0].identity.map((item) => item.format).join(', ')}; anchor: ${continued.scene.anchor.format}; previous frame: ${continued.scene.previousFrame.format}`);
    const fresh = await finder.call<Retrieved>('reference_retrieve', { ...byName, intent: { kind: 'new_scene' } });
    assert.equal(fresh.scene, null);
    assert.deepEqual(fresh.characters[0]?.identity.map((item) => item.referenceId).sort(), identityIds);
    // The sentence beside each file names outfit and lighting itself, to say that they stay behind.
    const freshText = JSON.stringify(fresh, (key, value: unknown) => (key === 'usage' ? undefined : value));
    for (const leaked of ['cream dress', 'outfit', shoot.sceneId, still.reference.referenceId, video.reference.referenceId]) {
      assert.ok(!freshText.includes(leaked), `a new shoot must not carry ${leaked}`);
    }
    log(`new_scene      → identity: ${fresh.characters[0].identity.map((item) => item.format).join(', ')}; scene: null; no outfit, frame or anchor from the old shoot`);

    // ── 6 ────────────────────────────────────────────────────────────────────────────────
    step('6. A wrong label is fixed without uploading again and the file id stays the same');
    const before = voice.reference;
    const corrected = await saver.call<{ outcome: string; files: { referenceId: string; version: number }[] }>('reference_correct', {
      mutationKey: saver.key(),
      files: [{
        referenceId: before.referenceId,
        expectedVersion: before.version,
        description: 'Mina reading two sentences in English.',
        tags: { add: [{ category: 'language', value: 'english' }], remove: [{ category: 'language', value: 'french' }] },
      }],
    });
    assert.deepEqual([corrected.outcome, corrected.files], ['corrected', [{ referenceId: before.referenceId, version: before.version + 1 }]]);
    const again = join(work, 'voice.wav');
    assert.equal((await fileCommand(agentUrl, finderKey.key, ['download', before.referenceId, again])).code, 0);
    assert.equal(await sha256(again), await sha256(fixture('voice.wav')));
    const stale = await saver.call<{ outcome: string; notCorrected: [Reference]; files: unknown[] }>('reference_correct', { mutationKey: saver.key(), files: [{ referenceId: before.referenceId, expectedVersion: before.version, description: 'stale' }] });
    const [now] = stale.notCorrected;
    assert.deepEqual([stale.outcome, stale.files, now.version, now.description], ['changed_meanwhile', [], before.version + 1, 'Mina reading two sentences in English.']);
    assert.deepEqual(now.tags, [{ category: 'language', value: 'english' }]);
    assert.deepEqual(now.characters, before.characters, 'what was not named is untouched');
    log(`reference_correct → same id ${before.referenceId}, version ${before.version} → ${now.version}, tags ${JSON.stringify(now.tags)}; file unchanged`);
    log(`a second correction with the old version → ${stale.outcome}, and the file as it is now`);

    // ── 7 ────────────────────────────────────────────────────────────────────────────────
    step('7. A revoked key stops working at once, and a key for another workspace sees nothing');
    const outsider = await agent(agentUrl, outsiderKey.key, 'outsider');
    const nothing = await outsider.call<{ characters: unknown[]; scenes: unknown[]; references: unknown[] }>('library_search', {});
    assert.deepEqual(nothing, { characters: [], nextCharacterCursor: null, scenes: [], nextSceneCursor: null, projects: [], references: [], nextCursor: null });
    const unknown = await outsider.call<{ outcome: string; missing: string[]; nextStep: string }>('reference_retrieve', { ...byName, intent: { kind: 'new_scene' } });
    assert.deepEqual([unknown.outcome, unknown.missing], ['not_found', ['Mina']]);
    assert.match(unknown.nextStep, /library_search/);
    assert.equal((await outsider.refused('reference_correct', { mutationKey: outsider.key(), files: [{ referenceId: before.referenceId, expectedVersion: 2, description: 'x' }] })).error.code, 'not_found');
    const blocked = await fileCommand(agentUrl, outsiderKey.key, ['download', photo.referenceId, join(work, 'stolen.png')]);
    assert.equal(blocked.code, 1);
    assert.match(blocked.stderr, /not_found/);
    log(`other workspace: library_search → ${JSON.stringify(nothing)}`);
    log(`other workspace: download of Mina’s reference id → refused: not_found`);

    assert.equal((await finder.call<{ authenticated: boolean }>('service_status')).authenticated, true);
    const revoked = await browser('POST', '/v1/agents/revoke', { agentId: finderKey.agentId });
    assert.equal(revoked.status, 200);
    await assert.rejects(finder.call('library_search', {}), (error: { data?: { status?: number } }) => error.data?.status === 401, 'the very next call is refused');
    const afterRevokeFile = await fileCommand(agentUrl, finderKey.key, ['download', photo.referenceId, join(work, 'late.png')]);
    assert.match(afterRevokeFile.stderr, /unauthenticated/);
    log(`POST /v1/agents/revoke → ${revoked.status}; the very next call with that key → 401; its file download → refused: unauthenticated`);
    assert.equal((await saver.call<{ authenticated: boolean }>('service_status')).authenticated, true, 'other keys are unaffected');

    const activity = (await browser('GET', `/v1/workspaces/activity?workspaceId=${workspace.workspaceId}`)).body as { characterCount: number; referenceCount: number; lastSavedAt: string | null };
    assert.deepEqual([activity.characterCount, activity.referenceCount], [1, 5]);
    assert.ok(activity.lastSavedAt);
    log(`GET /v1/workspaces/activity → ${JSON.stringify(activity)}`);

    // ── 8 ────────────────────────────────────────────────────────────────────────────────
    step('8. An agent connects by signing in, with nothing copied and nothing installed; it saves a photo, finds it in a fresh session and downloads it');
    const program = agentProgram({ baseUrl }, baseUrl, { name: 'Acceptance agent', mcpUrl: saverKey.mcpUrl });
    const asked = await program.ask();
    const page = await fetch(asked, { redirect: 'manual', headers: { cookie } });
    const at = page.headers.get('location') ?? '';
    assert.match(at, /^\/connect\?/, 'the browser is asked');
    const agentRequest = at.slice(at.indexOf('?') + 1);
    const shown = (await browser('POST', '/v1/account/agent-request', { agentRequest })).body as { name: string; returnsTo: { kind: string }; workspaces: unknown[] };
    assert.deepEqual([shown.name, shown.returnsTo.kind], ['Acceptance agent', 'computer']);
    const said = await browser('POST', '/v1/account/agent-request/answer', { agentRequest, allow: true, workspaceId: workspace.workspaceId });
    assert.equal(said.status, 200);
    await program.finish(said.body.url as string);
    log(`401 → browser → "${shown.name}" on this computer → Allow → connected (nothing of it is shown)`);
    const guest = await agent(agentUrl, program.transport, 'guest');
    await copyFile(fixture('side.png'), join(work, "Mina's window.png"));
    const { upload, command } = await guest.call<{ upload: string; command: string }>('upload_prepare', { fileNames: ["Mina's window.png"] });
    const sent = await shell(command, work);
    assert.equal(sent.code, 0, 'the curl command it was given');
    const saved = await guest.call<{ files: { referenceId: string }[] }>('reference_save', {
      mutationKey: guest.key(), upload, files: [{ name: "Mina's window.png", origin: 'generated', description: 'Mina, laughing by the window.', characters: [{ characterId: mina }] }],
    });
    const kept = { reference: await newest(guest, saved.files[0]?.referenceId) };
    await guest.close();
    const later = await agent(agentUrl, program.transport, 'later');
    const seen = await later.call<{ references: Reference[] }>('library_search', { query: 'Mina window' });
    assert.deepEqual(seen.references.map((item) => item.referenceId), [kept.reference.referenceId]);
    const download = await later.call<{ command: string; files: { fileName: string }[] }>('download_prepare', { referenceIds: [kept.reference.referenceId] });
    const [file] = download.files;
    assert.ok(file);
    assert.equal((await shell(download.command, work)).code, 0);
    assert.equal(await sha256(join(work, file.fileName)), original);
    assert.equal((await shell(download.command, work)).code, 1, 'an address works once');
    log(`upload_prepare → curl → reference_save → ${kept.reference.referenceId}; fresh session: library_search → download_prepare → curl: same bytes; the same command again → refused`);
    const agents = (await browser('GET', `/v1/agents?workspaceId=${workspace.workspaceId}`)).body.agents as { agentId: string; name: string; connectedBy: string }[];
    const mine = agents.filter((item) => item.connectedBy === 'sign_in');
    assert.deepEqual(mine.map((item) => item.name), ['Acceptance agent']);
    assert.equal((await browser('POST', '/v1/agents/revoke', { agentId: mine[0]?.agentId })).status, 200);
    await assert.rejects(later.call('library_search', {}));
    log('Disconnect → its next call is refused');
    await later.close().catch(() => undefined);

    // ── 9 ────────────────────────────────────────────────────────────────────────────────
    step('9. A name is put right, the whole library is taken out and compared, and what the owner no longer wants is removed');
    type Person = { characterId: string; name: string; aliases: string[]; version: number };
    const [person] = (await saver.call<{ characters: Person[] }>('library_search', { query: 'Mina' })).characters;
    assert.ok(person);
    const renamed = await saver.call<{ character: Person }>('library_rename', { target: { kind: 'character', characterId: mina }, expectedVersion: person.version, mutationKey: saver.key(), name: 'Wilhelmina' });
    assert.deepEqual([renamed.character.name, renamed.character.aliases.includes('Mina')], ['Wilhelmina', true]);
    assert.deepEqual((await saver.call<{ characters: Person[] }>('library_search', { query: 'Mina' })).characters, [renamed.character], 'the old name still finds her');
    log(`library_rename → "${renamed.character.name}", still found as ${renamed.character.aliases.join(', ')}`);

    const exported = await saver.call<{ fileCount: number; sizeBytes: number; parts: { command: string; fileName: string }[] }>('library_export');
    const takenOut = await mkdtemp(join(work, 'export-'));
    for (const part of exported.parts) {
      assert.equal((await shell(`${part.command} && tar -xf "${part.fileName}"`, takenOut)).code, 0, part.fileName);
      assert.equal((await shell(part.command, takenOut)).code, 1, 'each address works once');
    }
    const library = JSON.parse(await readFile(join(takenOut, 'model-me-library', 'library.json'), 'utf8')) as { format: string; characters: Person[]; references: (Reference & { file: string; sha256: string })[] };
    const everything = await saver.call<{ references: Reference[] }>('library_search', { limit: 50 });
    assert.deepEqual([library.format, library.characters.map((item) => item.name), exported.fileCount], ['model-me-library', ['Wilhelmina'], everything.references.length]);
    assert.deepEqual(library.references.map((item) => item.referenceId).sort(), everything.references.map((item) => item.referenceId).sort());
    for (const item of library.references) assert.equal(await sha256(join(takenOut, 'model-me-library', item.file)), item.sha256, item.file);
    assert.equal(library.references.find((item) => item.referenceId === photo.referenceId)?.sha256, original);
    log(`library_export → curl → tar -xf → library.json and ${String(library.references.length)} files, every SHA-256 as listed`);

    const [lastOne] = everything.references.filter((item) => item.referenceId === kept.reference.referenceId);
    assert.ok(lastOne);
    // The agent asks, the person reads and presses in their browser, and the same call then tells the agent.
    type Asked = { outcome: string; approvalUrl: string; filesThatLoseThem: number | null; fileCount: number; removed: { references: string[]; characters: string[] } };
    const removing = async (wish: Json, reads: string) => {
      const call = { ...wish, mutationKey: saver.key() };
      const asked = await saver.call<Asked>('library_remove', call);
      assert.equal(asked.outcome, 'needs_approval');
      const approval = new URL(asked.approvalUrl).searchParams.get('approval');
      const page = await browser('POST', '/v1/account/approval', { approval });
      assert.equal(page.status, 200);
      assert.ok(JSON.stringify([page.body.characters, page.body.files]).includes(reads), 'the page names what would go');
      assert.equal((await saver.call<Asked>('library_remove', call)).approvalUrl, asked.approvalUrl, 'nothing has gone yet');
      assert.deepEqual((await browser('POST', '/v1/account/approval/answer', { approval, delete: true, seen: page.body.seen })).body, { deleted: true });
      return saver.call<Asked>('library_remove', call);
    };
    const gone = await removing({ references: [{ referenceId: lastOne.referenceId, expectedVersion: lastOne.version }] }, lastOne.description);
    assert.deepEqual([gone.outcome, gone.removed.references], ['removed', [lastOne.referenceId]]);
    assert.equal((await saver.refused('download_prepare', { referenceIds: [lastOne.referenceId] })).error.code, 'not_found');
    const characters = [{ characterId: mina, expectedVersion: renamed.character.version }];
    const question = await saver.call<Asked>('library_remove', { characters, mutationKey: saver.key() });
    assert.deepEqual([question.outcome, question.fileCount], ['files_remain', 5]);
    const removed = await removing({ characters, keepFiles: true }, 'Wilhelmina');
    assert.deepEqual([removed.outcome, removed.filesThatLoseThem], ['removed', 5]);
    const left = await saver.call<{ characters: Person[]; references: Reference[] }>('library_search', { limit: 50 });
    assert.deepEqual([left.characters, left.references.length, left.references.flatMap((item) => item.characters)], [[], 5, []]);
    log('library_remove → a link; the owner reads the name and presses; the file is gone; the character asks back about 5 files; with keepFiles they stay without her');

    const signedOut = await browser('POST', '/v1/account/sign-out');
    assert.deepEqual(signedOut.body, { signedIn: false });
    assert.equal((await browser('POST', '/v1/workspaces', { name: 'late' })).status, 401);
    log('POST /v1/account/sign-out → {"signedIn":false}; the next account request → 401');

    await Promise.all([saver.close(), finder.close(), outsider.close()]);
    log('\nACCEPTANCE PASSED');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
