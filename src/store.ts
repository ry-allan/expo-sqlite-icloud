import type { SQLiteDatabase } from 'expo-sqlite';

import type { Item } from './native';

export type Value = string | number | null;
export type Row = Record<string, Value>;

export type Table = {
  /** The columns of its primary key, or of another unique index. */
  key: string[];
  /** Only the rows that have one of these values in that column. */
  only?: Record<string, Value[]>;
};

export type Conflict = {
  table: string;
  key: Value[];
  /** The row on this device, or null when there is none. */
  mine: Row | null;
  /** The row in iCloud, or null when it was deleted. */
  theirs: Row | null;
  /**
   * `synced`: nothing was changed here, so theirs only follows on from it. `changed`: both were.
   * `unknown`: this device has never compared it, as when it first meets an iCloud that has something.
   */
  mineIs: 'synced' | 'changed' | 'unknown';
  /** Whether it was changed here since theirs was. */
  newer: boolean;
};
export type Resolve = (conflict: Conflict) => 'mine' | 'theirs' | Row | undefined;

/** Where changes are remembered until iCloud has them. The database says so when a row is added. */
export const CHANGES = '_icloud_changes';
const META = '_icloud_meta';
/** What was sent, until it comes back: iCloud also tells a device about its own changes. */
const ECHO = '_icloud_echo';
/** Rows from elsewhere that can't be put in, such as when a unique value is taken. Tried again each time. */
const HELD = '_icloud_held';
const EVENTS = ['INSERT', 'UPDATE', 'DELETE'] as const;

const name = (text: string) => `"${text.replaceAll('"', '""')}"`;
const literal = (value: Value) => (typeof value === 'string' ? `'${value.replaceAll("'", "''")}'` : String(value));

const isBlob = (value: unknown) => typeof value === 'object' && value !== null;

function parse(data: string): Row | null {
  try {
    return data ? JSON.parse(data) : null;
  } catch {
    // Without the reason, which has some of the row in it.
    throw new Error("expo-sqlite-icloud: a row from iCloud can't be read");
  }
}

/** Everything that is done to the database. */
export function openStore(
  db: SQLiteDatabase,
  tables: Record<string, Table>,
  resolve: Resolve = () => undefined,
  scope?: string,
) {
  const order = Object.keys(tables);
  /** The names of rows, as SQL. */
  const item = (table: string, row = '') =>
    `json_array(${[literal(table), ...tables[table].key.map((column) => row + name(column))].join(', ')})`;
  const kept = (table: string, row = '') =>
    Object.entries(tables[table].only ?? {})
      .map(
        ([column, values]) => `(${values.map((value) => `${row}${name(column)} IS ${literal(value)}`).join(' OR ')})`,
      )
      .join(' AND ') || 'TRUE';

  db.execSync(`
    CREATE TABLE IF NOT EXISTS ${CHANGES} (item TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ${META} (key TEXT PRIMARY KEY, value) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${ECHO} (item TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${HELD} (item TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL) WITHOUT ROWID;
    INSERT OR IGNORE INTO ${META} VALUES ('clock', 0);
  `);
  const columns = Object.fromEntries(
    order.map((table) => {
      const all = db.getAllSync<{ name: string; type: string; pk: number }>(`PRAGMA table_info(${name(table)})`);
      if (!all.length) throw new Error(`expo-sqlite-icloud: there is no table ${table}. Make the tables first`);
      const missing = [...tables[table].key, ...Object.keys(tables[table].only ?? {})].find(
        (column) => !all.some((item) => item.name === column),
      );
      if (missing) throw new Error(`expo-sqlite-icloud: there is no column ${missing} in table ${table}`);
      const blob = all.find(({ type }) => type.toUpperCase() === 'BLOB');
      if (blob) throw new Error(`expo-sqlite-icloud: ${table}.${blob.name} is a BLOB, which can't be synced`);
      const unique = [
        all.filter(({ pk }) => pk).map((column) => column.name),
        ...db
          .getAllSync<{ name: string; unique: number; partial: number }>(`PRAGMA index_list(${name(table)})`)
          .filter((index) => index.unique && !index.partial)
          .map((index) =>
            db.getAllSync<{ name: string }>(`PRAGMA index_info(${name(index.name)})`).map((column) => column.name),
          ),
      ];
      const key = [...tables[table].key].sort().join();
      if (!unique.some((columns) => columns.sort().join() === key))
        throw new Error(
          `expo-sqlite-icloud: ${tables[table].key.join(', ')} is not the primary key of ${table}, or another unique index`,
        );
      return [table, all.map((item) => item.name)];
    }),
  );

  const read = (key: string) =>
    db.getFirstSync<{ value: string | number }>(`SELECT value FROM ${META} WHERE key = ?`, key)?.value ?? null;
  const write = (key: string, value: string | number | null) =>
    value === null
      ? db.runSync(`DELETE FROM ${META} WHERE key = ?`, key)
      : db.runSync(`INSERT OR REPLACE INTO ${META} VALUES (?, ?)`, key, value);

  // Later than anything seen from anywhere, so that a clock that is wrong can't make a new change look old.
  const tick = `UPDATE ${META} SET value = MAX(value + 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)) WHERE key = 'clock';`;
  const now = `(SELECT value FROM ${META} WHERE key = 'clock')`;
  const trigger = (table: string, event: (typeof EVENTS)[number]) => {
    // A row with a new key was deleted under its old one, and one that `only` no longer keeps was deleted for the others.
    const rows = event === 'UPDATE' ? ['OLD.', 'NEW.'] : event === 'DELETE' ? ['OLD.'] : ['NEW.'];
    // Not OR REPLACE: the statement that sets a trigger off decides what happens on a conflict in it.
    return `CREATE TRIGGER ${name(`_icloud_${table}_${event}`)} AFTER ${event} ON ${name(table)} WHEN ${rows.map((row) => `(${kept(table, row)})`).join(' OR ')} BEGIN
      ${tick}
      DELETE FROM ${CHANGES} WHERE item IN (${rows.map((row) => item(table, row)).join(', ')});
      ${rows
        .map(
          (row) => `INSERT INTO ${CHANGES} SELECT ${item(table, row)}, ${now}
            WHERE ${kept(table, row)} AND NOT EXISTS (SELECT 1 FROM ${CHANGES} WHERE item = ${item(table, row)});`,
        )
        .join('\n')}
    END;`;
  };

  if (scope) {
    db.runSync(`INSERT OR IGNORE INTO ${META} VALUES ('scope', ?)`, scope);
    if (read('scope') !== scope)
      throw new Error('expo-sqlite-icloud: use a separate database for each container and zone');
  }

  // Other tables or columns than last time, so what was skipped then is needed now. A table that was made again has lost its triggers.
  const shape = JSON.stringify([2, tables, columns]);
  const triggers = db.getAllSync<{ name: string; tbl_name: string }>(
    "SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_icloud\\_%' ESCAPE '\\'",
  );
  const whole = order.every((table) =>
    EVENTS.every((event) => triggers.some((old) => old.tbl_name === table && old.name === `_icloud_${table}_${event}`)),
  );
  if (read('shape') !== shape || !whole) {
    db.withTransactionSync(() => {
      for (const old of triggers) db.execSync(`DROP TRIGGER ${name(old.name)}`);
      for (const table of order) for (const event of EVENTS) db.execSync(trigger(table, event));
      write('reshaped', 1);
      write('shape', shape);
    });
  }

  function find(id: string) {
    const [table, ...key] = JSON.parse(id) as [string, ...Value[]];
    const known = Object.hasOwn(tables, table) && key.length === tables[table].key.length ? tables[table] : undefined;
    if (!known) return;
    return { table, key, where: known.key.map((column) => `${name(column)} IS ?`).join(' AND ') };
  }
  type Found = NonNullable<ReturnType<typeof find>>;
  const rowOf = ({ table, key, where }: Found) =>
    db.getFirstSync<Row>(`SELECT * FROM ${name(table)} WHERE ${where} AND ${kept(table)}`, key);

  /** To be sent as the next version after that one, and no later, so that it never wins over what somebody changed since. */
  function mark(id: string, after: number) {
    write('clock', Math.max(Number(read('clock')), after + 1));
    db.runSync(`INSERT OR REPLACE INTO ${CHANGES} VALUES (?, ?)`, id, after + 1);
  }

  function put({ table, key, where }: Found, row: Row | null) {
    if (!row) return db.runSync(`DELETE FROM ${name(table)} WHERE ${where}`, key);
    // A newer app may have more of them, and an older one fewer.
    const shared = columns[table].filter((column) => Object.hasOwn(row, column));
    return db.runSync(
      `INSERT INTO ${name(table)} (${shared.map(name).join(', ')}) VALUES (${shared.map(() => '?').join(', ')})
       ON CONFLICT (${tables[table].key.map(name).join(', ')}) DO UPDATE SET ${shared.map((column) => `${name(column)} = excluded.${name(column)}`).join(', ')}`,
      shared.map((column) => row[column]),
    );
  }

  const same = (table: string, mine: Row | null, theirs: Row | null) =>
    mine && theirs
      ? columns[table].every(
          (column) => !Object.hasOwn(theirs, column) || isBlob(mine[column]) || mine[column] === theirs[column],
        )
      : mine === theirs;
  /** Whether an older app sent it without something that is here, so that a new device would never get that. */
  const lacks = (table: string, theirs: Row, now: Row | null) =>
    !!now &&
    columns[table].some((column) => !Object.hasOwn(theirs, column) && now[column] !== null && !isBlob(now[column]));

  /** Whether `only` leaves it out, by what it says or by what is here under the same key. */
  function isPrivate({ table, key, where }: Found, mine: Row | null, theirs: Row | null) {
    const { only } = tables[table];
    if (!only) return false;
    if (
      theirs &&
      Object.entries(only).some(([column, values]) => Object.hasOwn(theirs, column) && !values.includes(theirs[column]))
    )
      return true;
    return !mine && !!db.getFirstSync(`SELECT 1 FROM ${name(table)} WHERE ${where}`, key);
  }

  const forget = (id: string) => db.runSync(`DELETE FROM ${CHANGES} WHERE item = ?`, id);

  /** One row from elsewhere. Says whether anything is different now. Throws when it can't be put in, and then nothing is. */
  function take(found: Found, { item, at, data }: Item): boolean {
    const waiting = db.getFirstSync<{ at: number }>(`SELECT at FROM ${CHANGES} WHERE item = ?`, item);
    const echo = db.getFirstSync<{ at: number }>(`SELECT at FROM ${ECHO} WHERE item = ?`, item);
    if (echo) db.runSync(`DELETE FROM ${ECHO} WHERE item = ?`, item);
    // While that version still waits it may be another device's, from the same millisecond.
    if (echo?.at === at && waiting?.at !== at) return false;
    const newer = !!waiting && waiting.at > at;
    const theirs = parse(data);
    const mine = rowOf(found);
    if (isPrivate(found, mine, theirs)) {
      if (!newer && theirs && isPrivate(found, mine, null)) mark(item, at);
      else if (!newer) forget(item);
      return false;
    }
    let changed = false;
    let send = false;
    if (!same(found.table, mine, theirs)) {
      const mineIs = !waiting ? 'synced' : waiting.at === 0 ? 'unknown' : 'changed';
      const winner =
        resolve({ table: found.table, key: found.key, mine, theirs, mineIs, newer }) ?? (newer ? 'mine' : 'theirs');
      if (winner === 'mine') {
        if (!newer) mark(item, at);
        return false;
      }
      put(found, winner === 'theirs' ? theirs : winner);
      changed = true;
      send = winner !== 'theirs';
    }
    if (send || (theirs && lacks(found.table, theirs, rowOf(found)))) mark(item, Math.max(at, waiting?.at ?? 0));
    else forget(item);
    return changed;
  }

  return {
    read,
    write,

    /** With an iCloud nobody has compared this device with yet. What is there wins, as nobody can say how old these rows are. */
    startOver: (account: string) =>
      db.withTransactionSync(() => {
        for (const table of order)
          db.runSync(
            `INSERT OR IGNORE INTO ${CHANGES} SELECT ${item(table)}, 0 FROM ${name(table)} WHERE ${kept(table)}`,
          );
        db.execSync(`DELETE FROM ${ECHO}; DELETE FROM ${HELD}`);
        write('token', null);
        write('reshaped', null);
        write('account', account);
      }),

    /** What iCloud doesn't have yet, apart from these versions of rows. */
    unsent: (most: number, without: Iterable<string> = []): Item[] =>
      db
        .getAllSync<{ item: string; at: number }>(
          `SELECT item, at FROM ${CHANGES} WHERE at || ' ' || item NOT IN (SELECT value FROM json_each(?)) ORDER BY rowid LIMIT ?`,
          JSON.stringify([...without]),
          most,
        )
        .map(({ item, at }) => {
          const found = find(item);
          const row = found && rowOf(found);
          return {
            item,
            at,
            data: row
              ? JSON.stringify(Object.fromEntries(Object.entries(row).filter(([, value]) => !isBlob(value))))
              : '',
          };
        }),

    /** Before sending, as iCloud may get it without this device ever hearing so. */
    sending: (items: Item[]) =>
      db.withTransactionSync(() => {
        for (const { item, at } of items) db.runSync(`INSERT OR REPLACE INTO ${ECHO} VALUES (?, ?)`, item, at);
      }),

    /** Not the ones that have changed again meanwhile. */
    sent: (items: Item[]) =>
      db.withTransactionSync(() => {
        for (const { item, at } of items) {
          db.runSync(`DELETE FROM ${CHANGES} WHERE item = ? AND at = ?`, item, at);
          db.runSync(`DELETE FROM ${HELD} WHERE item = ?`, item);
        }
      }),

    /** Puts in what other devices did, together with how far that is. Gives back the tables that are different now, and why rows couldn't be put in. */
    receive(items: Item[], token: string) {
      const changed = new Set<string>();
      const errors: unknown[] = [];
      // Remote child tombstones arrive separately. Prevent local cascades from deleting a newer child.
      const foreign = db.getFirstSync<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys;
      const violations = () => db.getAllSync('PRAGMA foreign_key_check').map((row) => JSON.stringify(row));
      const existing = new Set(foreign ? violations() : []);
      if (foreign) db.execSync('PRAGMA foreign_keys = OFF');
      try {
        db.withTransactionSync(() => {
          write(
            'clock',
            items.reduce((most, { at }) => Math.max(most, at), Number(read('clock'))),
          );
          const held = new Map(db.getAllSync<Item>(`SELECT * FROM ${HELD}`).map((row) => [row.item, row]));
          // A row can come twice when it is changed in between two pages.
          const latest = new Map([...held.values(), ...items].map((row) => [row.item, row]));
          const known = [...latest.values()].flatMap((row) => {
            const found = find(row.item);
            // From a newer app. Once this one is as new, its tables differ and it asks for everything again.
            return found ? [{ found, row, place: order.indexOf(found.table) }] : [];
          });
          known.sort((one, other) => one.place - other.place || (one.row.item < other.row.item ? -1 : 1));
          // What was deleted goes first, and what belongs to something before that: its unique values may be used again.
          let left = [...known.filter(({ row }) => !row.data).reverse(), ...known.filter(({ row }) => row.data)];
          for (let before = left.length + 1; left.length && left.length < before; ) {
            before = left.length;
            errors.length = 0;
            left = left.filter(({ found, row }) => {
              try {
                db.execSync('SAVEPOINT _icloud_receive_row');
                const applied = take(found, row);
                if (applied && foreign && violations().some((violation) => !existing.has(violation))) {
                  throw new Error('A related row is missing');
                }
                if (held.has(row.item)) db.runSync(`DELETE FROM ${HELD} WHERE item = ?`, row.item);
                db.execSync('RELEASE _icloud_receive_row');
                if (applied) changed.add(found.table);
                return false;
              } catch {
                db.execSync('ROLLBACK TO _icloud_receive_row; RELEASE _icloud_receive_row');
                if (held.get(row.item)?.at !== row.at)
                  errors.push(new Error('expo-sqlite-icloud: could not apply an iCloud row'));
                return true;
              }
            });
          }
          for (const { row } of left) {
            db.runSync(`INSERT OR REPLACE INTO ${HELD} VALUES (?, ?, ?)`, row.item, row.at, row.data);
            forget(row.item);
          }
          write('token', token);
        });
      } finally {
        if (foreign) db.execSync('PRAGMA foreign_keys = ON');
      }
      return { changed: [...changed], errors };
    },
  };
}
