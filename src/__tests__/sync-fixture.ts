import { DatabaseSync } from 'node:sqlite';
import type { SQLiteDatabase } from 'expo-sqlite';
import { vi } from 'vitest';

import { type CloudOptions, createCloudSync } from '..';
import type { Item, Place, Trouble } from '../native';

/** What Apple keeps, which hands out two rows at a time, and what the phone tells the app. */
const { apple, phone } = vi.hoisted(() => ({
  apple: {
    account: 'ann' as string | null,
    /** By account. No zone is null. */
    zones: {} as Record<string, Map<string, Item & { turn: number }> | null | undefined>,
    turn: 0,
    /** Throws this the next time something is asked. */
    trouble: {} as Partial<Record<'account' | 'pull' | 'push' | 'subscribe' | 'remove', Trouble>>,
    before: {} as { push?: () => void },
    takes: Number.POSITIVE_INFINITY,
    /** Doesn't answer this. */
    silent: null as 'account' | 'push' | null,
    finished: 0,
    finishOutcomes: [] as string[],
    malformed: 0,
    subscriptions: [] as (string | null)[],
  },
  phone: { listeners: new Map<string, Set<(event?: unknown) => void>>() },
}));
export const tell = (what: string, event?: unknown) =>
  phone.listeners.get(what)?.forEach((listener) => {
    listener(event);
  });

vi.mock('react-native', () => ({
  AppState: { addEventListener: (_: string, listener: () => void) => listen('app', listener) },
}));
vi.mock('expo-sqlite', () => ({ addDatabaseChangeListener: (listener: () => void) => listen('database', listener) }));
vi.mock('../native', () => {
  const fail = (code: string): never => {
    throw Object.assign(new Error(code), { code });
  };
  const asked = async (what: 'account' | 'pull' | 'push' | 'subscribe' | 'remove') => {
    if (apple.silent === what) await new Promise(() => {});
    const code = apple.trouble[what];
    delete apple.trouble[what];
    if (code) fail(code);
  };
  const zone = () => apple.zones[apple.account ?? ''] ?? fail('Gone');
  return {
    default: {
      addListener: listen,
      async account() {
        await asked('account');
        return apple.account;
      },
      async prepare() {
        apple.zones[apple.account ?? ''] ??= new Map();
      },
      async subscribe() {
        await asked('subscribe');
        apple.subscriptions.push(apple.account);
      },
      async remove() {
        await asked('remove');
        zone();
        apple.zones[apple.account ?? ''] = null;
      },
      async finish(outcome: string) {
        apple.finished++;
        apple.finishOutcomes.push(outcome);
      },
      async pull(_: unknown, token: string | null) {
        await asked('pull');
        const malformed = apple.malformed;
        apple.malformed = 0;
        const all = [...zone().values()]
          .filter(({ turn }) => turn > Number(token ?? 0))
          .sort((one, other) => one.turn - other.turn);
        const items = all.slice(0, 2);
        return {
          items: items.map(({ item, at, data }) => ({ item, at, data })),
          token: String(items.at(-1)?.turn ?? token ?? 0),
          more: all.length > 2,
          ...(malformed ? { malformed } : {}),
        };
      },
      async push(place: Place, items: Item[]) {
        apple.before.push?.();
        await asked('push');
        if (place.account && place.account !== apple.account) fail('Later');
        const there = zone();
        if (items.length > apple.takes || items.some(({ data }) => data.includes('huge'))) fail('TooLarge');
        if (items.some(({ item, at }) => (there.get(item)?.at ?? -1) >= at)) fail('Changed');
        for (const item of items) there.set(item.item, { ...item, turn: ++apple.turn });
      },
    },
  };
});
function listen(what: string, listener: (event?: unknown) => void) {
  const listeners = phone.listeners.get(what) ?? new Set();
  phone.listeners.set(what, listeners.add(listener));
  return { remove: () => listeners.delete(listener) };
}

export const SCHEMA = `
  CREATE TABLE habits (id TEXT PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE days (habit TEXT NOT NULL REFERENCES habits (id) ON DELETE CASCADE, day INTEGER NOT NULL, value INTEGER, PRIMARY KEY (habit, day)) WITHOUT ROWID;
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
`;
export const TABLES: CloudOptions['tables'] = {
  habits: { key: ['id'] },
  days: { key: ['habit', 'day'] },
  settings: { key: ['key'], only: { key: ['look', "it's"] } },
};

/** The part of expo-sqlite that is used, over Node's own. */
export function wrap(db: DatabaseSync) {
  const flat = (values: unknown[]) => values.flat() as (string | number | null)[];
  return {
    databasePath: '/var/mobile/test.db',
    execSync: (sql: string) => db.exec(sql),
    runSync: (sql: string, ...values: unknown[]) => db.prepare(sql).run(...flat(values)),
    getAllSync: (sql: string, ...values: unknown[]) => db.prepare(sql).all(...flat(values)),
    getFirstSync: (sql: string, ...values: unknown[]) => db.prepare(sql).get(...flat(values)) ?? null,
    isInTransactionSync: () => db.isTransaction,
    // As expo-sqlite does it: a BEGIN that fails rolls back what was going on.
    withTransactionSync(task: () => void) {
      try {
        db.exec('BEGIN');
        task();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as SQLiteDatabase;
}

export function device(options: Partial<CloudOptions> & { db?: DatabaseSync; schema?: string } = {}) {
  const { db = new DatabaseSync(':memory:'), schema = SCHEMA, ...rest } = options;
  if (schema) db.exec(schema);
  db.exec('PRAGMA foreign_keys = ON');
  const errors: unknown[] = [];
  const received: string[][] = [];
  const cloud = createCloudSync({
    database: wrap(db),
    container: 'iCloud.test',
    tables: TABLES,
    onReceive: (tables) => received.push(tables),
    onError: (error) => errors.push(error),
    ...rest,
  });
  return {
    db,
    cloud,
    errors,
    received,
    run: (sql: string) => db.exec(sql),
    all: (table: string) =>
      db
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .map((row) => Object.values(row)),
    waiting: () =>
      db
        .prepare('SELECT item FROM _icloud_changes')
        .all()
        .map(({ item }) => item),
  };
}
export type Device = ReturnType<typeof device>;
export async function meet(...devices: Device[]) {
  for (const { cloud } of [...devices, ...devices]) await cloud.sync();
}

/** SQLite asks the computer for the time, so the only way to have a wrong clock is to write one. */
export const pretend = ({ run }: Device, ahead: number) =>
  run(`UPDATE _icloud_meta SET value = ${Date.now() + ahead} WHERE key = 'clock'`);

export function resetCloudFixture() {
  Object.assign(apple, {
    account: 'ann',
    zones: {},
    turn: 0,
    trouble: {},
    before: {},
    takes: Number.POSITIVE_INFINITY,
    silent: null,
    finished: 0,
    finishOutcomes: [],
    malformed: 0,
    subscriptions: [],
  });
  phone.listeners.clear();
}

export { apple, phone };
