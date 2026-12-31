import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { inWorkspace } from '../../src/db/tx.ts';
import { createPool } from '../../src/db/pool.ts';
import { loadSetupConfig } from '../../src/config/index.ts';
import { createLogger } from '../../src/logger.ts';
import { connectAsApp, createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { TestAgent, TestService } from '../support/library.ts';

/**
 * Workspace isolation, tested in the database itself: these tests connect as the restricted
 * role the service uses and try to get at another workspace with plain SQL. Nothing here
 * goes through the application's own checks, because the point is that the database refuses
 * even if the application were wrong.
 */
const WORKSPACE_TABLES = ['agents', 'characters', 'scenes', 'media', 'refs', 'ref_labels', 'ref_tags', 'ref_character_tags', 'mutations', 'removal_requests', 'upload_files', 'storage_used', 'storage_reserved', 'projects', 'project_refs'];

let service: TestService;
let app: pg.Client;
let a: TestAgent;
let b: TestAgent;
let aReference: string;
let aCharacter: string;

const rollbackAfter = async <T>(workspaceId: string | null, work: () => Promise<T>): Promise<T> => {
  await app.query('BEGIN');
  try {
    if (workspaceId !== null) await app.query("SELECT set_config('model_me.workspace_id', $1, true)", [workspaceId]);
    return await work();
  } finally {
    await app.query('ROLLBACK');
  }
};
const sqlState = async (work: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await work();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

before(async () => {
  service = await startTestService();
  const browser = await signIn(service);
  a = await createAgent(service, browser, await createWorkspace(browser, 'A'), 'a');
  b = await createAgent(service, browser, await createWorkspace(browser, 'B'), 'b');
  for (const agent of [a, b]) {
    const character = (await agent.op<{ character: { characterId: string } }>('character_define', { mutationKey: agent.nextKey(), name: 'Mina' })).result.character.characterId;
    const scene = (await agent.op<{ scene: { sceneId: string } }>('scene_define', { mutationKey: agent.nextKey(), name: 'Rooftop' })).result.scene.sceneId;
    const saved = await agent.op<{ files: { referenceId: string }[] }>('reference_save', {
      mutationKey: agent.nextKey(),
      ...(await agent.sent('face.jpg', {
        description: 'portrait',
        tags: [{ category: 'view', value: 'front' }],
        characters: [{ characterId: character, role: 'primary_identity', tags: [{ category: 'outfit', value: 'cream dress' }] }],
        sceneId: scene,
      })),
    });
    assert.equal(saved.status, 200);
    if (agent === a) {
      aReference = saved.result.files[0]?.referenceId ?? '';
      aCharacter = character;
    }
  }
  app = await connectAsApp(service.appUrl);
});
after(async () => {
  await app.end();
  await service.stop();
});

test('the service’s role is not a superuser, cannot bypass row level security and owns no table', async () => {
  const role = (await app.query<{ n: number; v: string }>('SELECT current_user AS name, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit FROM pg_roles WHERE rolname = current_user')).rows[0] as Record<string, unknown>;
  assert.deepEqual(role, { name: 'model_me_app', rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolinherit: false });
  assert.equal((await app.query<{ n: number; v: string }>("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('model_me', 'model_me_auth', 'model_me_meta') AND tableowner = current_user")).rows[0]?.n, 0);
  assert.equal((await app.query<{ n: number; v: string }>("SELECT count(*)::int AS n FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = current_user")).rows[0]?.n, 0, 'it is a member of no other role');
});

test('row level security is enabled and forced on every table that holds workspace data, each keyed by workspace', async () => {
  const tables = (await service.database.query<{ name: string; enabled: boolean; forced: boolean; policies: number; keyed: boolean }>(
    `SELECT c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
            (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
            EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum = i.indkey[0]
                     WHERE i.indrelid = c.oid AND i.indisprimary AND att.attname = 'workspace_id') AS keyed
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'model_me' AND c.relkind = 'r' ORDER BY c.relname`,
  ));
  const byName = new Map(tables.map((table) => [table.name, table]));
  for (const name of WORKSPACE_TABLES) {
    const table = byName.get(name);
    assert.ok(table, name);
    assert.deepEqual({ enabled: table.enabled, forced: table.forced, keyed: table.keyed }, { enabled: true, forced: true, keyed: true }, name);
    assert.ok(table.policies >= 1, name);
  }
  const workspaces = byName.get('workspaces');
  assert.deepEqual({ enabled: workspaces?.enabled, forced: workspaces?.forced }, { enabled: true, forced: true });
  // Every table with a workspace_id column is on the list above, or is the one documented exception.
  const withWorkspace = (await service.database.query<{ name: string }>(
    "SELECT table_name AS name FROM information_schema.columns WHERE table_schema = 'model_me' AND column_name = 'workspace_id' ORDER BY 1",
  )).map((row) => row.name);
  // The exceptions hold opaque ids only: hashes of keys and of one-time addresses of files and exports, the lists of uploads and of small pictures awaiting cleanup, what is being deleted, and removals on their way to the removal log.
  assert.deepEqual(withWorkspace, [...WORKSPACE_TABLES, 'agent_keys', 'closings', 'export_addresses', 'file_addresses', 'media_cleanup', 'picture_cleanup', 'removal_outbox'].sort());
  const cleanupColumns = await service.database.query<{ name: string }>(
    "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'model_me' AND table_name = 'media_cleanup' ORDER BY 1",
  );
  assert.deepEqual(cleanupColumns.map((row) => row.name), ['created_at', 'media_id', 'workspace_id'], 'nothing but two ids and a time');
  const pictureColumns = await service.database.query<{ name: string }>(
    "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'model_me' AND table_name = 'picture_cleanup' ORDER BY 1",
  );
  assert.deepEqual(pictureColumns.map((row) => row.name), ['gone_at', 'media_id', 'workspace_id'], 'the same');
  const addressColumns = await service.database.query<{ name: string }>(
    "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'model_me' AND table_name = 'file_addresses' ORDER BY 1",
  );
  assert.deepEqual(addressColumns.map((row) => row.name), ['agent_id', 'expires_at', 'reference_id', 'session_id', 'token_hash', 'upload_id', 'upload_position', 'workspace_id'], 'a hash, ids, a number and a time');
  const exportColumns = await service.database.query<{ name: string }>(
    "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'model_me' AND table_name = 'export_addresses' ORDER BY 1",
  );
  assert.deepEqual(
    exportColumns.map((row) => row.name),
    ['after_at', 'after_id', 'agent_id', 'expires_at', 'library_at', 'library_id', 'part', 'parts', 'through_at', 'through_id', 'token_hash', 'user_id', 'workspace_id'],
    'a hash, ids, times and two numbers',
  );
  const closingColumns = await service.database.query<{ name: string }>(
    "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'model_me' AND table_name = 'closings' ORDER BY 1",
  );
  assert.deepEqual(closingColumns.map((row) => row.name), ['begun_at', 'erasing_at', 'id', 'needs_log', 'needs_steps', 'ready_at', 'user_id', 'working_until', 'workspace_id'], 'ids, times and what it needs: the fixed names of steps, and yes or no');
  // Looking up one file of a person enters their library and leaves it again, whoever they are.
  for (const before of [null, b.workspaceId]) {
    const after = await rollbackAfter(before, async () => {
      await app.query('SELECT * FROM model_me.file_of_person($1, $2, $3)', ['somebody else', a.workspaceId, aReference]);
      return (await app.query<{ id: string | null }>('SELECT model_me.current_workspace() AS id')).rows[0]?.id;
    });
    assert.equal(after, before);
  }
  // Every foreign key between workspace tables carries the workspace, so a row cannot point across.
  const loose = await service.database.query<{ name: string }>(
    `SELECT con.conname AS name FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class f ON f.oid = con.confrelid
      WHERE con.contype = 'f' AND n.nspname = 'model_me' AND c.relname = ANY($1) AND f.relname = ANY($1)
        AND NOT EXISTS (SELECT 1 FROM pg_attribute att WHERE att.attrelid = c.oid AND att.attnum = ANY(con.conkey) AND att.attname = 'workspace_id')`,
    [WORKSPACE_TABLES],
  );
  assert.deepEqual(loose, []);
});

test('with no workspace set, the role sees no row of any workspace table and can write none', async () => {
  for (const table of [...WORKSPACE_TABLES, 'workspaces']) {
    assert.equal((await app.query<{ n: number; v: string }>(`SELECT count(*)::int AS n FROM model_me.${table}`)).rows[0]?.n, 0, table);
  }
  assert.equal(await sqlState(() => app.query("INSERT INTO model_me.characters (workspace_id, id, name) VALUES ($1, 'chr_00000000000000000000000001', 'X')", [a.workspaceId])), '42501');
  assert.equal((await app.query<{ n: number; v: string }>("UPDATE model_me.characters SET name = 'stolen'")).rowCount, 0);
  assert.equal((await app.query<{ n: number; v: string }>('DELETE FROM model_me.refs')).rowCount, 0);
});

test('acting for one workspace, plain SQL cannot read, change, delete or reference another workspace’s rows', async () => {
  await rollbackAfter(b.workspaceId, async () => {
    for (const table of WORKSPACE_TABLES) {
      const rows = (await app.query<{ workspace_id: string }>(`SELECT DISTINCT workspace_id FROM model_me.${table}`)).rows;
      assert.ok(rows.every((row) => row.workspace_id === b.workspaceId), table);
      assert.equal((await app.query<{ n: number; v: string }>(`SELECT count(*)::int AS n FROM model_me.${table} WHERE workspace_id = $1`, [a.workspaceId])).rows[0]?.n, 0, table);
    }
    assert.equal((await app.query<{ n: number; v: string }>('SELECT count(*)::int AS n FROM model_me.refs WHERE id = $1', [aReference])).rows[0]?.n, 0);
    assert.equal((await app.query<{ n: number; v: string }>("UPDATE model_me.refs SET description = 'stolen' WHERE id = $1", [aReference])).rowCount, 0);
    assert.equal((await app.query<{ n: number; v: string }>('DELETE FROM model_me.characters WHERE id = $1', [aCharacter])).rowCount, 0);
    assert.deepEqual((await app.query<{ id: string }>('SELECT id FROM model_me.workspaces')).rows.map((row) => row.id), [b.workspaceId], 'only its own workspace row');
  });
  // Writing a row into the other workspace is refused by the policy's check.
  assert.equal(
    await rollbackAfter(b.workspaceId, () => sqlState(() => app.query("INSERT INTO model_me.characters (workspace_id, id, name) VALUES ($1, 'chr_00000000000000000000000002', 'X')", [a.workspaceId]))),
    '42501',
  );
  // Moving one of its own rows into the other workspace is refused too.
  assert.equal(await rollbackAfter(b.workspaceId, () => sqlState(() => app.query('UPDATE model_me.characters SET workspace_id = $1', [a.workspaceId]))), '42501');
  // A row of its own cannot point at the other workspace's character: the composite key has no such row.
  assert.equal(
    await rollbackAfter(b.workspaceId, () =>
      sqlState(() => app.query("INSERT INTO model_me.ref_labels (workspace_id, reference_id, character_id, role) SELECT workspace_id, id, $1, 'primary_identity' FROM model_me.refs LIMIT 1", [aCharacter])),
    ),
    '23503',
  );
});

test('the role cannot switch the protection off or step around it', async () => {
  for (const statement of [
    'ALTER TABLE model_me.refs DISABLE ROW LEVEL SECURITY',
    'ALTER TABLE model_me.refs NO FORCE ROW LEVEL SECURITY',
    'DROP POLICY refs_workspace ON model_me.refs',
    'CREATE POLICY open ON model_me.refs USING (true)',
    'SET ROLE postgres',
    'SET SESSION AUTHORIZATION modelme_test',
    'ALTER ROLE model_me_app BYPASSRLS',
    'CREATE TABLE model_me.side_door (id int)',
    'TRUNCATE model_me.refs',
    'UPDATE model_me.agent_keys SET workspace_id = workspace_id',
    'UPDATE model_me_meta.schema_migrations SET checksum = checksum',
  ]) {
    const state = await sqlState(() => app.query(statement));
    assert.ok(state !== undefined && /^(42501|42704|22023|0A000|42P01)$/.test(state), `${statement} → ${state ?? 'succeeded'}`);
  }
  assert.equal((await app.query<{ n: number; v: string }>("SELECT current_setting('row_security') AS v")).rows[0]?.v, 'on');
  // Asking for row security to be off does not show other rows: it makes the query fail.
  await app.query('BEGIN');
  await app.query('SET LOCAL row_security = off');
  assert.equal(await sqlState(() => app.query('SELECT count(*) FROM model_me.refs')), '42501');
  await app.query('ROLLBACK');
});

test('the workspace setting ends with its transaction, so a pooled connection carries nothing to its next user', async () => {
  // One physical connection, as behind a transaction pooler: every transaction lands on it.
  const pool = createPool({ ...loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, poolMax: 1 }, createLogger('error', () => undefined));
  try {
    const pid = async (): Promise<number> => (await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
    const first = await pid();
    const seen = await inWorkspace(pool, a.workspaceId, async (tx) => ({
      pid: (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid,
      rows: (await tx.query('SELECT 1 FROM model_me.refs')).rowCount,
      timeout: (await tx.query<{ v: string }>("SELECT current_setting('statement_timeout') AS v")).rows[0]?.v,
    }));
    assert.deepEqual([seen.pid, seen.rows], [first, 1]);
    assert.notEqual(seen.timeout, '0', 'the statement limit is set for the transaction');
    // After COMMIT, the same connection acts for nobody.
    const afterCommit = await pool.query<{ pid: number; workspace: string | null; timeout: string; n: number }>(
      "SELECT pg_backend_pid() AS pid, model_me.current_workspace() AS workspace, current_setting('statement_timeout') AS timeout, (SELECT count(*)::int FROM model_me.refs) AS n",
    );
    assert.deepEqual(afterCommit.rows[0], { pid: first, workspace: null, timeout: '0', n: 0 });
    // After a failure and ROLLBACK, likewise.
    await assert.rejects(inWorkspace(pool, a.workspaceId, (tx) => tx.query('SELECT 1/0')));
    assert.deepEqual((await pool.query('SELECT pg_backend_pid() AS pid, model_me.current_workspace() AS workspace, (SELECT count(*)::int FROM model_me.refs) AS n')).rows[0], { pid: first, workspace: null, n: 0 });
    // Interleaved work for two workspaces on that one connection never sees the other's rows.
    const results = await Promise.all(
      Array.from({ length: 20 }, (_unused, index) => {
        const agent = index % 2 === 0 ? a : b;
        return inWorkspace(pool, agent.workspaceId, async (tx) => ({
          expected: agent.workspaceId,
          found: (await tx.query<{ workspace_id: string }>('SELECT DISTINCT workspace_id FROM model_me.refs')).rows.map((row) => row.workspace_id),
        }));
      }),
    );
    for (const result of results) assert.deepEqual(result.found, [result.expected]);
    // The service sets nothing at connection start, which a transaction pooler would refuse or lose.
    assert.equal((pool.options as { options?: string }).options, undefined);
    assert.equal((pool.options as { statement_timeout?: number }).statement_timeout, undefined);
  } finally {
    await pool.end();
  }
});

test('through the service, an agent of one workspace cannot reach another’s character, scene, reference or file by id', async () => {
  const inspect = await b.op('character_inspect', { character: { by: 'id', characterId: aCharacter } });
  assert.deepEqual([inspect.status, inspect.error.code], [404, 'not_found']);
  assert.equal((await b.op('reference_correct', { mutationKey: b.nextKey(), files: [{ referenceId: aReference, expectedVersion: 1, description: 'x' }] })).error.code, 'not_found');
  assert.equal((await b.download(aReference)).status, 404);
  const save = await b.op('reference_save', { mutationKey: b.nextKey(), ...(await b.sent('side.png', { characters: [{ characterId: aCharacter }] })) });
  assert.equal(save.error.code, 'not_found', 'another workspace’s character id cannot be attached');
  // An upload of one workspace is nothing in the other.
  const foreign = await a.sent('side.png');
  const viaForeign = await b.op('reference_save', { mutationKey: b.nextKey(), ...foreign });
  const viaUnknown = await b.op('reference_save', { mutationKey: b.nextKey(), ...foreign, upload: 'upl_00000000000000000000000000' });
  assert.equal((await b.op('upload_prepare', { upload: foreign.upload, fileNames: ['other.png'] })).error.code, 'not_found');
  assert.equal(viaForeign.ok, false);
  assert.deepEqual([viaForeign.status, viaForeign.error], [viaUnknown.status, viaUnknown.error], 'indistinguishable from an upload that never existed');
  const own = await b.op<{ references: unknown[]; characters: unknown[] }>('library_search', {});
  assert.deepEqual([own.result.references.length, own.result.characters.length], [1, 1]);
});

test('when the application role could bypass row level security, no operation or owner request runs', async () => {
  const before = await b.op('library_search', {});
  assert.equal(before.status, 200);
  const browser = await signIn(service);
  await service.database.query('ALTER ROLE model_me_app BYPASSRLS');
  try {
    const refused = await b.op('library_search', {});
    assert.deepEqual([refused.status, refused.error.code], [503, 'service_unavailable']);
    assert.equal((await b.download(aReference)).status, 503);
    assert.equal((await browser('GET', `/v1/agents?workspaceId=${a.workspaceId}`)).status, 503);
    assert.match(service.logs.join(''), /"reason":"role_can_bypass_row_security"/);
  } finally {
    await service.database.query('ALTER ROLE model_me_app NOBYPASSRLS');
  }
  assert.equal((await b.op('library_search', {})).status, 200);
});
