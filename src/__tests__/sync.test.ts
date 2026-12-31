import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { CloudOptions } from '..';
import { apple, device, meet, phone, pretend, resetCloudFixture, SCHEMA, TABLES, tell, wrap } from './sync-fixture';

beforeEach(resetCloudFixture);

afterEach(() => {
  vi.useRealTimers();
});

test('what is there already goes to a new device, and nothing that is only for one', async () => {
  const one = device({
    schema: `${SCHEMA} INSERT INTO habits VALUES ('a', 'Read'), ('b', 'Walk'); INSERT INTO days VALUES ('a', 1, 2), ('a', 2, NULL), ('b', 1, 1); INSERT INTO settings VALUES ('look', 'mono'), ('it''s', 'x'), ('sound', 'off')`,
  });
  const two = device();
  await meet(one, two);
  expect(two.all('habits')).toEqual([
    ['a', 'Read'],
    ['b', 'Walk'],
  ]);
  expect(two.all('days')).toEqual([
    ['a', 1, 2],
    ['a', 2, null],
    ['b', 1, 1],
  ]);
  expect(two.all('settings')).toEqual([
    ["it's", 'x'],
    ['look', 'mono'],
  ]);
  expect(two.received).toEqual([['habits', 'days', 'settings']]);
  expect([one.cloud.getState(), two.cloud.getState()]).toEqual(['synced', 'synced']);
  // Its own changes that come back are nothing new.
  expect(one.received).toEqual([]);
  expect([...one.waiting(), ...two.waiting()]).toEqual([]);
});

test('adding, changing and deleting go both ways, and a new key is a row that moved', async () => {
  const [one, two] = [device(), device()];
  one.run("INSERT INTO habits VALUES ('a', 'Read'), ('b', 'Walk'); INSERT INTO days VALUES ('a', 1, 2)");
  await meet(one, two);
  two.run(
    "UPDATE habits SET name = 'Run' WHERE id = 'b'; UPDATE days SET day = 5; INSERT OR REPLACE INTO habits VALUES ('c', 'Swim'); INSERT INTO habits VALUES ('c', 'Dive') ON CONFLICT (id) DO UPDATE SET name = excluded.name",
  );
  await meet(two, one);
  expect(one.all('habits')).toEqual([
    ['a', 'Read'],
    ['b', 'Run'],
    ['c', 'Dive'],
  ]);
  expect(one.all('days')).toEqual([['a', 5, 2]]);
  // Its days go with it.
  one.run("DELETE FROM habits WHERE id = 'a'");
  await meet(one, two);
  expect(two.all('habits')).toEqual([
    ['b', 'Run'],
    ['c', 'Dive'],
  ]);
  expect(two.all('days')).toEqual([]);
  expect(two.db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
});

test('of two changes made apart the last one wins, whoever comes online first', async () => {
  for (const firstBack of [0, 1]) {
    apple.zones = {};
    const phones = [device(), device()];
    phones[0].run("INSERT INTO habits VALUES ('a', 'Read')");
    await meet(...phones);
    pretend(phones[0], 1_000);
    pretend(phones[1], 2_000);
    phones[0].run("UPDATE habits SET name = 'Older'");
    phones[1].run("UPDATE habits SET name = 'Newer'");
    await meet(phones[firstBack], phones[1 - firstBack]);
    expect(phones.map((phone) => phone.all('habits'))).toEqual([[['a', 'Newer']], [['a', 'Newer']]]);
  }
});

test('a change made after another device was heard of is newer, even if that one has its clock years ahead', async () => {
  const [one, two] = [device(), device()];
  pretend(one, 1e11);
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await meet(one, two);
  two.run("UPDATE habits SET name = 'Walk'");
  await meet(two, one);
  expect(one.all('habits')).toEqual([['a', 'Walk']]);
  expect(two.cloud.getState()).toBe('synced');
});

test('nothing newer is written over when another device sends at the same moment', async () => {
  const [one, two] = [device(), device()];
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await meet(one, two);
  one.run("UPDATE habits SET name = 'Older'");
  apple.before.push = () => {
    delete apple.before.push;
    const zone = apple.zones.ann!;
    for (const [item, value] of zone)
      zone.set(item, { ...value, at: Date.now() + 5_000, data: '{"id":"a","name":"Newer"}', turn: ++apple.turn });
  };
  await one.cloud.sync();
  expect(one.all('habits')).toEqual([['a', 'Newer']]);
  expect(one.cloud.getState()).toBe('synced');
});

test('a change made while it is being sent is sent as well', async () => {
  const [one, two] = [device(), device()];
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  apple.before.push = () => {
    delete apple.before.push;
    one.run("UPDATE habits SET name = 'Walk'");
  };
  await meet(one, two);
  expect(two.all('habits')).toEqual([['a', 'Walk']]);
});

test('the app can decide, and both devices end up with it', async () => {
  const resolve: CloudOptions['resolve'] = ({ table, mine, theirs }) => {
    if (table === 'settings' && mine && theirs) return Number(mine.value) < Number(theirs.value) ? 'mine' : 'theirs';
    if (table === 'habits' && mine && theirs) return { id: mine.id, name: [mine.name, theirs.name].sort().join(' + ') };
  };
  const [one, two] = [device({ resolve }), device({ resolve })];
  one.run("INSERT INTO settings VALUES ('look', '5')");
  two.run("INSERT INTO settings VALUES ('look', '3')");
  await meet(one, two);
  expect([one, two].map((phone) => phone.all('settings'))).toEqual([[['look', '3']], [['look', '3']]]);

  const [three, four] = [device({ resolve }), device({ resolve })];
  three.run("INSERT INTO habits VALUES ('a', 'Read')");
  await three.cloud.sync();
  four.run("INSERT INTO habits VALUES ('a', 'Walk')");
  await four.cloud.sync();
  expect(four.all('habits')).toEqual([['a', 'Read + Walk']]);
  expect([...apple.zones.ann!.values()].map(({ data }) => data)).toContain('{"id":"a","name":"Read + Walk"}');
});

test('without a connection everything waits, and is sent once there is one', async () => {
  const [one, two] = [device(), device()];
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  apple.trouble.account = 'Later';
  await one.cloud.sync();
  expect(one.cloud.getState()).toBe('waiting');
  apple.trouble.push = 'Full';
  await one.cloud.sync();
  expect(one.cloud.getState()).toBe('full');
  expect(one.waiting()).toEqual(['["habits","a"]']);
  await meet(one, two);
  expect(two.all('habits')).toEqual([['a', 'Read']]);
  expect(one.errors).toEqual([]);
});

test('signing out changes nothing here, and another account gets all of it without mixing the first one up', async () => {
  const one = device();
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await one.cloud.sync();
  apple.account = null;
  await one.cloud.sync();
  expect(one.cloud.getState()).toBe('signedOut');
  expect(one.all('habits')).toEqual([['a', 'Read']]);
  apple.account = 'bob';
  one.run("INSERT INTO habits VALUES ('b', 'Walk')");
  await one.cloud.sync();
  expect([apple.zones.ann!.size, apple.zones.bob!.size]).toEqual([1, 2]);
});

test('once somebody deletes the copy it stays off everywhere and nothing on the devices goes, until it is turned on', async () => {
  const [one, two] = [device(), device()];
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await meet(one, two);
  await one.cloud.deleteCopy();
  await meet(one, two);
  expect([one, two].map((phone) => [phone.cloud.getState(), phone.all('habits')])).toEqual([
    ['off', [['a', 'Read']]],
    ['off', [['a', 'Read']]],
  ]);
  expect(apple.zones.ann).toBeNull();
  // Also after opening it again.
  expect(device({ db: two.db, schema: '' }).cloud.getState()).toBe('off');
  two.cloud.setEnabled(true);
  await two.cloud.sync();
  expect(two.cloud.getState()).toBe('synced');
  expect(apple.zones.ann!.size).toBe(1);
});

test('an old token, or encrypted data that was reset, starts again without losing anything', async () => {
  const one = device();
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await one.cloud.sync();
  one.run("INSERT INTO habits VALUES ('b', 'Walk')");
  apple.trouble.pull = 'Expired';
  await one.cloud.sync();
  expect([one.cloud.getState(), apple.zones.ann!.size]).toEqual(['synced', 2]);
  apple.zones.ann = null;
  apple.trouble.pull = 'Reset';
  await one.cloud.sync();
  expect([one.cloud.getState(), apple.zones.ann!.size, one.all('habits').length]).toEqual(['synced', 2, 2]);
});

test('a newer app gets what an older one had to skip, and the older one never clears what it does not know', async () => {
  const newer = `${SCHEMA} ALTER TABLE habits ADD COLUMN colour TEXT; CREATE TABLE notes (day INTEGER PRIMARY KEY, text TEXT)`;
  const tables = { ...TABLES, notes: { key: ['day'] } };
  const [old, updated] = [device(), device({ schema: newer, tables })];
  updated.run("INSERT INTO habits VALUES ('a', 'Read', 'red'); INSERT INTO notes VALUES (1, 'Rain')");
  await meet(updated, old);
  expect(old.all('habits')).toEqual([['a', 'Read']]);
  old.run("UPDATE habits SET name = 'Walk'");
  await meet(old, updated);
  expect(updated.all('habits')).toEqual([['a', 'Walk', 'red']]);

  old.run(
    "ALTER TABLE habits ADD COLUMN colour TEXT; CREATE TABLE notes (day INTEGER PRIMARY KEY, text TEXT); INSERT INTO notes VALUES (2, 'Sun')",
  );
  const again = device({ db: old.db, schema: '', tables });
  await meet(again, updated);
  expect(again.all('notes')).toEqual([
    [1, 'Rain'],
    [2, 'Sun'],
  ]);
  expect(updated.all('notes')).toEqual([
    [1, 'Rain'],
    [2, 'Sun'],
  ]);
});

test('too much at once goes in smaller parts, and one row that is too big does not hold up the rest', async () => {
  const one = device();
  one.run(
    `INSERT INTO habits VALUES ('a', 'huge'), ${Array.from({ length: 20 }, (_, index) => `('b${index}', 'Read')`).join(', ')}`,
  );
  apple.takes = 3;
  await one.cloud.sync();
  expect(apple.zones.ann!.size).toBe(20);
  expect(one.waiting()).toEqual(['["habits","a"]']);
  expect(one.errors).toHaveLength(1);
});

test('a row that cannot be put in is kept aside and said once, and everything else goes both ways', async () => {
  const [one, two] = [device({ schema: SCHEMA.replace('name TEXT NOT NULL', 'name TEXT') }), device()];
  one.run("INSERT INTO habits VALUES ('a', 'Read'), ('b', NULL)");
  two.run("INSERT INTO habits VALUES ('c', 'Swim')");
  await meet(one, two, one, two);
  expect(two.all('habits')).toEqual([
    ['c', 'Swim'],
    ['a', 'Read'],
  ]);
  expect(one.all('habits')).toContainEqual(['c', 'Swim']);
  expect([two.cloud.getState(), two.errors.length]).toEqual(['synced', 1]);
  one.run("UPDATE habits SET name = 'Walk' WHERE id = 'b'");
  await meet(one, two);
  expect(two.all('habits')).toContainEqual(['b', 'Walk']);
});

const UNIQUE = { schema: SCHEMA.replace('name TEXT NOT NULL', 'name TEXT NOT NULL UNIQUE') };

test('a unique value can move to another row, and one taken twice waits until it is free', async () => {
  const [one, two] = [device(UNIQUE), device(UNIQUE)];
  one.run("INSERT INTO habits VALUES ('b', 'Read')");
  await meet(one, two);
  one.run("DELETE FROM habits; INSERT INTO habits VALUES ('a', 'Read')");
  await meet(one, two);
  expect(two.all('habits')).toEqual([['a', 'Read']]);
  expect(two.errors).toEqual([]);

  one.run("INSERT INTO habits VALUES ('c', 'Walk')");
  two.run("INSERT INTO habits VALUES ('d', 'Walk')");
  await meet(one, two);
  expect([one.cloud.getState(), two.cloud.getState()]).toEqual(['synced', 'synced']);
  two.run("UPDATE habits SET name = 'Run' WHERE id = 'd'");
  await meet(two, one);
  expect(new Set(one.all('habits').map(String))).toEqual(new Set(['a,Read', 'c,Walk', 'd,Run']));
  expect(new Set(two.all('habits').map(String))).toEqual(new Set(['a,Read', 'c,Walk', 'd,Run']));
});

test('a transaction of the app is left alone', async () => {
  const [one, two] = [device(), device()];
  two.run("INSERT INTO habits VALUES ('z', 'Swim')");
  await two.cloud.sync();
  one.run("BEGIN; INSERT INTO habits VALUES ('a', 'Read')");
  const syncing = one.cloud.sync();
  await new Promise((done) => setTimeout(done, 60));
  one.run("INSERT INTO habits VALUES ('b', 'Walk'); COMMIT");
  await syncing;
  expect(one.all('habits')).toEqual([
    ['a', 'Read'],
    ['b', 'Walk'],
    ['z', 'Swim'],
  ]);
});

test('the app is asked about what others did, and told what it is compared with', async () => {
  const asked: string[] = [];
  const resolve: CloudOptions['resolve'] = ({ mine, theirs, mineIs }) => {
    asked.push(`${mine?.name} ${theirs?.name} ${mineIs}`);
    return undefined;
  };
  const [one, two] = [device({ resolve }), device()];
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await one.cloud.sync();
  one.run("UPDATE habits SET name = 'Walk'");
  await one.cloud.sync();
  // Its own, coming back.
  expect(asked).toEqual([]);
  await meet(two);
  two.run("UPDATE habits SET name = 'Run'");
  await meet(two, one);
  one.run("UPDATE habits SET name = 'Swim'");
  two.run("UPDATE habits SET name = 'Dive'");
  await meet(two, one);
  const three = device({ resolve, schema: `${SCHEMA} INSERT INTO habits VALUES ('a', 'Old')` });
  await three.cloud.sync();
  expect(asked.map((line) => line.split(' ')[2])).toEqual(['synced', 'changed', 'unknown']);
});

test('a column an older app does not send reaches every device', async () => {
  const [old, one] = [device(), device()];
  old.run("INSERT INTO habits VALUES ('a', 'Read')");
  await meet(old, one);
  // Filled in while updating, before anything was sent.
  one.run("ALTER TABLE habits ADD COLUMN colour TEXT; UPDATE habits SET colour = 'red'");
  const updated = device({ db: one.db, schema: '' });
  await meet(updated);
  pretend(old, 1_000);
  old.run("UPDATE habits SET name = 'Walk'");
  await meet(old, updated);
  const fresh = device({ schema: `${SCHEMA} ALTER TABLE habits ADD COLUMN colour TEXT` });
  await meet(fresh);
  expect(fresh.all('habits')).toEqual([['a', 'Walk', 'red']]);
  expect([...old.waiting(), ...updated.waiting(), ...fresh.waiting()]).toEqual([]);
});

test('a row that becomes private goes elsewhere and stays as it is here', async () => {
  const schema = 'CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT, shared INTEGER)';
  const tables = { notes: { key: ['id'], only: { shared: [1, null] } } };
  const [one, two] = [device({ schema, tables }), device({ schema, tables })];
  one.run("INSERT INTO notes VALUES ('a', 'x', 1), ('b', 'y', NULL), ('c', 'z', 0)");
  await meet(one, two);
  expect(two.all('notes')).toEqual([
    ['a', 'x', 1],
    ['b', 'y', null],
  ]);
  one.run("UPDATE notes SET text = 'mine', shared = 0 WHERE id = 'a'");
  await meet(one, two);
  expect(two.all('notes')).toEqual([['b', 'y', null]]);
  two.run("INSERT INTO notes VALUES ('a', 'theirs', 1)");
  await meet(two, one);
  expect(one.all('notes')).toContainEqual(['a', 'mine', 0]);
  expect(one.waiting()).toEqual([]);
});

test('a setting that only a newer app shares stays as it is in an older one', async () => {
  const [old, newer] = [
    device(),
    device({ tables: { ...TABLES, settings: { key: ['key'], only: { key: ['look', 'sound'] } } } }),
  ];
  old.run("INSERT INTO settings VALUES ('sound', 'off')");
  newer.run("INSERT INTO settings VALUES ('sound', 'on')");
  await meet(old, newer);
  newer.run('DELETE FROM settings');
  await meet(newer, old);
  expect(old.all('settings')).toEqual([['sound', 'off']]);
});

test('a table that was made again is still watched', async () => {
  const one = device();
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await one.cloud.sync();
  one.run(
    'PRAGMA foreign_keys = OFF; CREATE TABLE n (id TEXT PRIMARY KEY, name TEXT NOT NULL); INSERT INTO n SELECT * FROM habits; DROP TABLE habits; ALTER TABLE n RENAME TO habits',
  );
  const again = device({ db: one.db, schema: '' });
  again.run("INSERT INTO habits VALUES ('b', 'Walk')");
  await again.cloud.sync();
  expect(apple.zones.ann?.size).toBe(2);
});

test('a row iCloud would not take is sent once it is smaller', async () => {
  const one = device();
  one.run("INSERT INTO habits VALUES ('a', 'huge')");
  await one.cloud.sync();
  one.run("UPDATE habits SET name = 'small'");
  await one.cloud.sync();
  expect([apple.zones.ann?.size, one.waiting()]).toEqual([1, []]);
});

test('somebody else signing in at that very moment does not turn it off', async () => {
  const one = device();
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await one.cloud.sync();
  one.run("INSERT INTO habits VALUES ('b', 'Walk')");
  apple.before.push = () => {
    delete apple.before.push;
    apple.account = 'bob';
  };
  await one.cloud.sync();
  await one.cloud.sync();
  expect([one.cloud.getState(), apple.zones.bob?.size, apple.zones.ann?.size]).toEqual(['synced', 2, 1]);
});

test('turned off while it is fetching, nothing is put in any more', async () => {
  const [one, two] = [device(), device()];
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await one.cloud.sync();
  const syncing = two.cloud.sync();
  two.cloud.setEnabled(false);
  await syncing;
  expect([two.all('habits'), two.cloud.getState()]).toEqual([[], 'off']);
});

test('a mistake in what the app does with it stops nothing', async () => {
  const fail = () => {
    throw new Error('app');
  };
  const [one, two] = [device(), device({ onReceive: fail, onError: fail })];
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  two.run("INSERT INTO habits VALUES ('b', 'Walk')");
  await meet(one, two);
  expect([two.cloud.getState(), one.all('habits').length]).toEqual(['synced', 2]);
});

test('three devices that do anything, in any order, end up the same', async () => {
  let seed = 7;
  const pick = (most: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % most;
  };
  for (let round = 0; round < 200; round++) {
    apple.zones = {};
    const devices = [device(), device(), device()];
    for (let step = 0; step < 40; step++) {
      const one = devices[pick(3)];
      const [id, day] = ['abc'[pick(3)], pick(3)];
      one.run('PRAGMA foreign_keys = OFF');
      one.run(
        [
          `INSERT INTO habits VALUES ('${id}', 'n${step}') ON CONFLICT (id) DO UPDATE SET name = excluded.name`,
          `INSERT OR REPLACE INTO days VALUES ('${id}', ${day}, ${step})`,
          `DELETE FROM habits WHERE id = '${id}'`,
          `DELETE FROM days WHERE habit = '${id}' AND day = ${day}`,
          `UPDATE OR REPLACE days SET day = ${pick(3)} WHERE habit = '${id}' AND day = ${day}`,
          `INSERT OR REPLACE INTO settings VALUES ('look', '${step}')`,
        ][pick(6)],
      );
      if (pick(3) === 0) {
        const trouble = (['Later', 'Expired', undefined, undefined] as const)[pick(4)];
        if (trouble) apple.trouble[pick(2) ? 'push' : 'pull'] = trouble;
        await one.cloud.sync();
        apple.trouble = {};
      }
    }
    await meet(...devices, ...devices);
    const [one, ...others] = devices.map(({ all, waiting, errors }) => ({
      rows: ['habits', 'days', 'settings'].map((table) => all(table).map(String).sort()),
      waiting: waiting(),
      errors,
    }));
    expect(one.waiting).toEqual([]);
    expect(one.errors).toEqual([]);
    for (const other of others) expect(other).toEqual(one);
  }
});

test('three devices with foreign keys enabled never leave broken references', async () => {
  let seed = 19;
  const pick = (most: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % most;
  };
  for (let round = 0; round < 50; round++) {
    apple.zones = {};
    const devices = [device(), device(), device()];
    for (let step = 0; step < 30; step++) {
      const one = devices[pick(3)];
      const [id, day] = ['ab'[pick(2)], pick(3)];
      const action = pick(4);
      if (action === 0) {
        one.run(`INSERT INTO habits VALUES ('${id}', 'n${step}') ON CONFLICT (id) DO UPDATE SET name = excluded.name`);
      } else if (action === 1) {
        if (one.db.prepare('SELECT 1 FROM habits WHERE id = ?').get(id)) {
          one.run(`INSERT OR REPLACE INTO days VALUES ('${id}', ${day}, ${step})`);
        }
      } else if (action === 2) {
        one.run(`DELETE FROM habits WHERE id = '${id}'`);
      } else {
        one.run(`DELETE FROM days WHERE habit = '${id}' AND day = ${day}`);
      }
      if (pick(3) === 0) await one.cloud.sync();
    }
    await meet(...devices, ...devices);
    for (const one of devices) {
      expect(one.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(one.cloud.getState()).toBe('synced');
    }
  }
});

test('mistakes in the tables are said at once', () => {
  expect(() => device({ tables: { nothing: { key: ['id'] } } })).toThrow('there is no table nothing');
  expect(() => device({ tables: { habits: { key: ['uid'] } } })).toThrow('there is no column uid in table habits');
  expect(() =>
    device({ schema: 'CREATE TABLE photos (id TEXT PRIMARY KEY, file BLOB)', tables: { photos: { key: ['id'] } } }),
  ).toThrow("photos.file is a BLOB, which can't be synced");
  expect(() => device({ tables: { habits: { key: ['name'] } } })).toThrow('name is not the primary key of habits');
});

test('a change is sent soon after it is made, and only for its own database, until it is stopped', async () => {
  vi.useFakeTimers();
  const one = device();
  const stop = one.cloud.start();
  await vi.advanceTimersByTimeAsync(0);
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  tell('database', { databaseFilePath: '/private/var/mobile/other.db', tableName: '_icloud_changes' });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(apple.zones.ann?.size).toBe(0);
  // As iOS says it. It is the same file.
  tell('database', { databaseFilePath: '/private/var/mobile/test.db', tableName: '_icloud_changes' });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(apple.zones.ann?.size).toBe(1);
  stop();
  expect([...phone.listeners.values()].map((listeners) => listeners.size)).toEqual([0, 0, 0, 0]);
});

test('a push brings what is new, and the app may sleep once every database is done', async () => {
  vi.useFakeTimers();
  const [one, two] = [device(), device()];
  for (const { cloud } of [one, two]) cloud.start();
  await vi.advanceTimersByTimeAsync(0);
  // Also when it was opened for one.
  expect(apple.finished).toBe(1);
  const three = device();
  three.run("INSERT INTO habits VALUES ('a', 'Read')");
  await three.cloud.sync();
  tell('onICloudChange');
  await vi.advanceTimersByTimeAsync(0);
  expect([one.all('habits').length, two.all('habits').length, apple.finished]).toEqual([1, 1, 2]);
});

test('without an answer it tries again by itself', async () => {
  vi.useFakeTimers();
  for (const silent of ['account', 'push'] as const) {
    apple.zones = {};
    apple.silent = silent;
    const one = device();
    const stop = one.cloud.start();
    one.run("INSERT INTO habits VALUES ('a', 'Read')");
    await vi.advanceTimersByTimeAsync(61_000);
    expect(one.cloud.getState()).toBe('waiting');
    apple.silent = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect([one.cloud.getState(), one.errors]).toEqual(['synced', []]);
    stop();
  }
});

test('an update of the app does not bring back a copy somebody deleted', async () => {
  const [one, two] = [device(), device()];
  await meet(one, two);
  await one.cloud.deleteCopy();
  two.run('ALTER TABLE habits ADD COLUMN colour TEXT');
  const updated = device({ db: two.db, schema: '' });
  await updated.cloud.sync();
  expect([updated.cloud.getState(), apple.zones.ann]).toEqual(['off', null]);
});

test('an old token sends everything again, as the copy may have been made again without it', async () => {
  const one = device();
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await one.cloud.sync();
  apple.zones.ann = new Map();
  apple.trouble.pull = 'Expired';
  await one.cloud.sync();
  expect(apple.zones.ann.size).toBe(1);
});

test('without pushes it still syncs', async () => {
  const one = device();
  apple.trouble.subscribe = 'Unexpected';
  await one.cloud.sync();
  expect([one.cloud.getState(), one.errors.length]).toEqual(['synced', 1]);
});

test('where there is no iCloud it is off, and stays so', async () => {
  vi.resetModules();
  vi.doMock('../native', () => ({ default: null }));
  const { createCloudSync: elsewhere } = await import('..');
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const cloud = elsewhere({ database: wrap(db), container: 'iCloud.test', tables: TABLES });
  cloud.start()();
  cloud.setEnabled(true);
  await cloud.sync();
  await cloud.deleteCopy();
  expect(cloud.getState()).toBe('off');
});

test('a newer public edit cannot cancel a pending privacy deletion', async () => {
  const schema = 'CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT, shared INTEGER)';
  const tables = { notes: { key: ['id'], only: { shared: [1] } } };
  const [one, two] = [device({ schema, tables }), device({ schema, tables })];
  one.run("INSERT INTO notes VALUES ('a', 'original', 1)");
  await meet(one, two);
  one.run('UPDATE notes SET shared = 0');
  pretend(two, 10_000);
  two.run("UPDATE notes SET text = 'new public edit'");
  await meet(two, one);
  expect(one.all('notes')).toEqual([['a', 'original', 0]]);
  expect(two.all('notes')).toEqual([]);
});

test('a concurrent child is not orphaned or deleted by a remote parent deletion', async () => {
  const [one, two] = [device(), device()];
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await meet(one, two);
  one.run("DELETE FROM habits WHERE id = 'a'");
  two.run("INSERT INTO days VALUES ('a', 1, 1)");
  await meet(one, two);
  expect(one.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(two.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(one.all('habits')).toEqual([]);
  expect(one.all('days')).toEqual([]);
  expect(two.all('habits')).toEqual([['a', 'Read']]);
  expect(two.all('days')).toEqual([['a', 1, 1]]);
});

test('a trigger error does not disclose row contents to onError', async () => {
  const [one, two] = [device(), device()];
  one.run("INSERT INTO habits VALUES ('a', 'private marker')");
  two.run(`CREATE TRIGGER reject_habit AFTER INSERT ON habits BEGIN SELECT RAISE(ABORT, 'row: ' || NEW.name); END`);
  await meet(one, two);
  expect(two.errors).toHaveLength(1);
  expect(String(two.errors[0])).not.toContain('private marker');
  expect(two.all('habits')).toEqual([]);
});

test('a second zone cannot overwrite the first zone triggers', async () => {
  const one = device();
  expect(() => device({ db: one.db, schema: '', zone: 'Other', tables: { days: TABLES.days } })).toThrow(
    'use a separate database',
  );
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await one.cloud.sync();
  expect(apple.zones.ann?.size).toBe(1);
});

test('push subscription retries after failure and follows the current account', async () => {
  const one = device();
  apple.trouble.subscribe = 'Later';
  await one.cloud.sync();
  await Promise.resolve();
  expect(apple.subscriptions).toEqual([]);
  await one.cloud.sync();
  await vi.waitFor(() => expect(apple.subscriptions).toEqual(['ann']));
  apple.account = 'bob';
  await one.cloud.sync();
  await vi.waitFor(() => expect(apple.subscriptions).toEqual(['ann', 'bob']));
});

test('sync diagnostics show the operation and safe CloudKit code, and clear after recovery', async () => {
  const one = device();
  apple.trouble.account = 'Later';
  await one.cloud.sync();
  expect(one.cloud.getDiagnostic()).toBe('account Later');
  await one.cloud.sync();
  expect(one.cloud.getDiagnostic()).toBeNull();
  apple.before.push = () => {
    throw Object.assign(new Error('CloudKit error 7. Record: private-note'), { code: 'Later' });
  };
  one.run("INSERT INTO habits VALUES ('a', 'Read')");
  await one.cloud.sync();
  expect(one.cloud.getDiagnostic()).toBe('upload 7');
  expect(one.errors).toEqual([]);
  apple.before.push = () => {
    throw new Error('secret row data');
  };
  await one.cloud.sync();
  expect(one.cloud.getDiagnostic()).toBe('upload unexpected');
  expect(one.errors).toHaveLength(1);
  expect(String(one.errors[0])).not.toContain('secret row data');
  delete apple.before.push;
  await one.cloud.sync();
  expect(one.cloud.getDiagnostic()).toBeNull();
});

test('sync diagnostic reports timeout when iCloud does not answer', async () => {
  vi.useFakeTimers();
  apple.silent = 'account';
  const one = device();
  const syncing = one.cloud.sync();
  await vi.advanceTimersByTimeAsync(60_000);
  await syncing;
  expect(one.cloud.getState()).toBe('waiting');
  expect(one.cloud.getDiagnostic()).toBe('account timeout');
});

test('malformed CloudKit records are reported without failing sync', async () => {
  const one = device();
  apple.malformed = 2;
  await one.cloud.sync();
  expect(one.cloud.getState()).toBe('synced');
  expect(one.errors).toHaveLength(1);
});

test('background push reports noData, newData, and failed outcomes to iOS', async () => {
  vi.useFakeTimers();
  const one = device();
  const stop = one.cloud.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(apple.finishOutcomes).toEqual(['noData']);

  const two = device();
  two.run("INSERT INTO habits VALUES ('a', 'Read')");
  await two.cloud.sync();
  tell('onICloudChange');
  await vi.advanceTimersByTimeAsync(0);
  expect(apple.finishOutcomes).toEqual(['noData', 'newData']);

  apple.trouble.pull = 'Later';
  tell('onICloudChange');
  await vi.advanceTimersByTimeAsync(0);
  expect(apple.finishOutcomes).toEqual(['noData', 'newData', 'failed']);
  stop();
});

test('requiring an iCloud account never reports deletion when signed out', async () => {
  const one = device();
  apple.account = null;
  await expect(one.cloud.deleteCopy({ requireAccount: true })).rejects.toThrow('An iCloud account is required');
  expect(one.cloud.getState()).not.toBe('off');
});
