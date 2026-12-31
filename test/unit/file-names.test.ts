import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newId } from '../../src/ids.ts';
import { fileNameOf, idsInQuery } from '../../src/library/file-names.ts';

const ID = 'ref_01jf8zq3m5n7p9r2s4t6v8w0d1';
type Role = 'primary_identity' | 'secondary_context';
const who = (name: string, role: Role = 'secondary_context') => ({ characterId: newId('chr'), name, role, tags: [] });
const named = (characters: ReturnType<typeof who>[], scene: string | null = null, fileName: string | null = null, referenceId = ID): string =>
  fileNameOf({ referenceId, format: 'webp', fileName, characters, scene: scene === null ? null : { sceneId: newId('scn'), name: scene } });

test('a file name says who is in it, whether it defines them or which shoot it is from, and ends with the whole id', () => {
  assert.equal(named([who('Mina Park', 'primary_identity')]), `mina-park_identity_${ID}.webp`);
  assert.equal(named([who('Mina Park', 'primary_identity')], 'Pink gallery'), `mina-park_identity_${ID}.webp`);
  assert.equal(named([who('Mina Park')], 'Pink gallery'), `mina-park_pink-gallery_${ID}.webp`);
  assert.equal(named([who('Mina Park')]), `mina-park_${ID}.webp`);
  assert.equal(named([who('Ilse'), who('Ivo')], 'Street'), `ilse-and-ivo_street_${ID}.webp`);
  assert.equal(named([who('Ilse'), who('Ivo'), who('Tom'), who('Kai')], 'Street'), `ilse-and-3-more_street_${ID}.webp`);
  assert.equal(named([who('Tom'), who('Ilse', 'primary_identity')], 'Street'), `ilse_identity-and-others_${ID}.webp`, 'it defines Ilse, and Tom is in it too');
  assert.equal(named([], 'Street'), `street_${ID}.webp`);
  assert.equal(named([]), `${ID}.webp`);
});

test('the own name of the file stands before the id, without its ending, and not when it says nothing or is the name of a download', () => {
  const mina = who('Mina Park');
  assert.equal(named([who('Mina Park', 'primary_identity')], null, 'IMG_2037.HEIC'), `mina-park_identity_img-2037_${ID}.webp`);
  assert.equal(named([mina], 'Pink gallery', 'final_07.png'), `mina-park_pink-gallery_final-07_${ID}.webp`);
  assert.equal(named([mina], null, 'IMG_2032.jpg'), `mina-park_img-2032_${ID}.webp`);
  assert.equal(named([], null, 'IMG_2032.jpg'), `img-2032_${ID}.webp`);
  for (const [own, said] of [['roof.final.v07.PNG', 'roof-final-v07'], ['take 1.2', 'take-1-2'], ['Zoë’s Straße.jpeg', 'zoe-s-strasse'], ['identity', 'file-identity']] as const) {
    assert.equal(named([mina], null, own), `mina-park_${said}_${ID}.webp`, own);
  }
  const other = newId('ref');
  for (const none of [null, '写真.jpg', '….png', '.jpg', `mina-park_identity_img-2037_${other}.webp`, `mina_street_${other} (1).webp`, `${other.toUpperCase()}.png`]) {
    assert.equal(named([mina], 'Pink gallery', none), `mina-park_pink-gallery_${ID}.webp`, String(none));
  }
  assert.equal(named([mina], null, `blue dress mina-park_${other}.webp`), `mina-park_blue-dress_${ID}.webp`, 'what was added stays');
});

test('where there is little room an own name loses its front and keeps its last 12 characters, and who and the shoot share the rest', () => {
  const crowd = ['Ilse', 'Ivo', 'Tom', ...Array.from({ length: 13 }, (_, index) => `Extra ${index}`)];
  const long = 'Client delivery pink gallery second round retouched_final_v07.png';
  const [end, id] = ['ched-final-v07'.slice(-12), `_${ID}.webp`];
  const alone = named([who('Mina')], null, long);
  assert.ok(alone.startsWith('mina_') && alone.endsWith(`-retouched-final-v07${id}`) && alone.length <= 77, alone);
  assert.equal(named([who('Mina Park')], 'Pink gallery', 'rooftop-wide-angle-0815.jpg'), `mina-park_pink-gallery_op-wide-angle-0815${id}`);
  for (const people of [['Maximiliane von Hohenstein-Waldburg'], ['Maximiliane Hohenstein', 'Alexander Waldburg'], ['Ilse', 'Ivo', 'Tom'], crowd]) {
    for (const scene of [null, 'Summer campaign in the mountains', 'Roof', 'Identity of a brand']) {
      for (const roles of ['none', 'one', 'all']) {
        const name = named(people.map((person, index) => who(person, roles === 'all' || (roles === 'one' && index === 0) ? 'primary_identity' : 'secondary_context')), scene, long);
        assert.ok(name.endsWith(`${end}${id}`) && `model-me-library/files/${name}`.length <= 100, name);
        assert.match(name, /^[a-z]{3}/, 'enough of the first one to know them');
      }
    }
  }
});

/** The same numbers every time (mulberry32), so that a failure can be repeated. */
function numbersFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

test('of any people, roles, shoot and own name the path fits, every part is whole, and only a file that defines somebody says identity', (t) => {
  const below = numbersFrom(180);
  const pick = <T>(list: readonly T[]): T => list[below(list.length)] as T;
  /** What somebody is called, and how the name of their file has to begin. */
  const PEOPLE = [
    ['Maximiliane Hohenstein', 'max'], ['Alexander Waldburg', 'ale'], ['Mina Park', 'min'], ['Al', 'al'], ['J. K. Lee', 'j-k'], ['X', 'x'], ['Zoë Łuksza', 'zoe'], ['ミナ', 'cha'], ['محمد', 'cha'],
    ['Дарья', 'cha'], ['', 'cha'], ['👩‍🎤', 'cha'], ['-rf', 'rf'], ['a-------b', 'a-b'], ['7 of 9', '7-o'], ['w'.repeat(80), 'www'], ['ab '.repeat(26), 'ab'],
  ] as const;
  const WORDS = ['identity', 'Identity', 'IDENTITY and others', 'my identity', 'identity1234', 'identity-7', 'x', '7', 'IMG_2037', 'final v07', 'Pink gallery', 'Summer campaign in the mountains', '東京', '', ' ', '--', '_', '.', 'é', 'y'.repeat(90), 'a b c d e f g h'] as const;
  const written = (): string => Array.from({ length: 1 + below(3) }, () => pick(WORDS)).join(pick(['', ' ', '-', '_', '.']));
  let longest = 0;
  for (let turn = 0; turn < 20_000; turn += 1) {
    const people = Array.from({ length: below(7) }, () => ({ person: pick(PEOPLE), role: pick(['primary_identity', 'secondary_context'] as const) }));
    const [scene, own] = [below(3) === 0 ? null : written(), below(6) === 0 ? null : written() + pick(['', '.webp', '.JPG', '.heic', '.mp4'])];
    const name = fileNameOf({
      referenceId: ID, format: pick(['webp', 'jpeg', 'mp4', 'wav']), fileName: own, scene: scene === null ? null : { sceneId: 'scn', name: scene },
      characters: people.map(({ person, role }) => ({ characterId: 'chr', name: person[0], role, tags: [] })),
    });
    const told = `${name} of ${JSON.stringify({ people, scene, own })}`;
    const path = `model-me-library/files/${name}`.length;
    longest = Math.max(longest, path);
    assert.ok(path <= 100, told);
    assert.match(name, /^(?:[a-z0-9]+(?:-[a-z0-9]+)*_){0,3}ref_[0-9a-z]{26}\.[a-z0-9]{3,4}$/, told);
    const defined = people.filter(({ role }) => role === 'primary_identity');
    const parts = name.slice(0, name.indexOf(ID)).split('_').slice(0, -1);
    // Where nobody is named, the shoot or the own name comes first.
    const others = people.length === 0 ? parts : parts.slice(1);
    if (people.length > 0) assert.ok(parts[0]?.startsWith((defined[0] ?? people[0])?.person[1] ?? ''), told);
    if (defined.length === 0) assert.ok(others.every((part) => !part.startsWith('identity')), told);
    else assert.equal(others[0], defined.length < people.length ? 'identity-and-others' : 'identity', told);
  }
  t.diagnostic(`the longest path has ${longest} characters`);
});

test('a name that is not fit for the archive after all is the id and the ending alone', () => {
  const file = { referenceId: ID, fileName: 'IMG_2037.jpg', scene: null, characters: [who('Maximiliane von Hohenstein-Waldburg')] };
  assert.equal(fileNameOf({ ...file, format: 'm'.repeat(20) }), `${ID}.${'m'.repeat(20)}`);
  assert.deepEqual(idsInQuery(`${ID}.webp`), { referenceIds: [ID], words: ' ' });
});

test('of what somebody wrote only a to z, 0 to 9 and - are left, and the name stays short enough for the archive', () => {
  const hostile = [
    'Zoë Łuksza', 'Straße', 'ミナ', '👩‍🎤', '../../etc/passwd', '$(touch pwned)', '`id`', `"'; rm -rf ~`, '-rf', '%APPDATA%', 'a\nb', '.', '___', 'ref_01', 'x'.repeat(120), 'ab '.repeat(40), '－ＭＩＮＡ－',
  ];
  for (const one of hostile) {
    for (const other of [null, ...hostile]) {
      for (const scene of [null, ...hostile]) {
        for (const role of ['primary_identity', 'secondary_context'] as const) {
          for (const own of other === null ? [null, ...hostile] : [null, one]) {
            const name = named([who(one, role), ...(other === null ? [] : [who(other)])], scene, own);
            assert.match(name, /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(_[a-z0-9]([a-z0-9-]*[a-z0-9])?){0,2}_ref_[0-9a-z]{26}\.webp$/, name);
            assert.ok(`model-me-library/files/${name}`.length <= 100, name);
          }
        }
      }
    }
  }
  assert.equal(named([who('Zoë Łuksza')], 'Straße'), `zoe-luksza_strasse_${ID}.webp`);
  assert.equal(named([who('ミナ')], '東京'), `character_scene_${ID}.webp`);
});

test('no shoot and no file name can pass for an identity, and two files never share a name', () => {
  assert.equal(named([who('Mina')], 'Identity'), `mina_scene-identity_${ID}.webp`);
  assert.equal(named([who('Mina')], null, 'identity.jpg'), `mina_file-identity_${ID}.webp`);
  assert.equal(named([who('Mina')], 'Street', 'Identity and others 3.jpg'), `mina_street_file-identity-and-others-3_${ID}.webp`);
  const role = /_identity/;
  for (let front = 0; front < 60; front += 1) {
    for (const scene of [null, 'Summer campaign in the mountains']) {
      for (const people of [['Mina'], ['Maximiliane Hohenstein', 'Alexander Waldburg']]) {
        const name = named(people.map((person) => who(person)), scene, `${'x'.repeat(front)} identity 12.png`);
        assert.ok(!role.test(name) && name.length <= 77, name);
      }
    }
  }
  assert.notEqual(named([who('ミナ')], null, null, newId('ref')), named([who('トム')], null, null, newId('ref')));
});

test('an id is found in a query as it is, in a file name, in a path, in capitals and in the name of a second copy', () => {
  for (const written of [ID, ID.toUpperCase(), `mina-park_identity_${ID}.webp`, `files/mina_identity_${ID}.webp`, `mina_identity_${ID} (1).webp`, `mina_identity_${ID}(2).webp`]) {
    const { referenceIds, words } = idsInQuery(written);
    assert.deepEqual([referenceIds, words.trim()], [[ID], ''], written);
  }
  const other = newId('ref');
  assert.deepEqual(idsInQuery(`${ID},${other}`).referenceIds, [ID, other]);
  assert.deepEqual(idsInQuery(`rooftop ${ID} dusk`).words.split(/\s+/), ['rooftop', 'dusk']);
  for (const none of ['mina park', 'ref_01', `${ID}x`, 'ref_']) assert.deepEqual(idsInQuery(none), { referenceIds: [], words: none });
});
