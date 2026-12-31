import { addDatabaseChangeListener, type SQLiteDatabase } from 'expo-sqlite';
import { useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import Native, { type Item, type Place, type Trouble } from './native';
import { CHANGES, openStore, type Resolve, type Table } from './store';

export type { Conflict, Resolve, Row, Table, Value } from './store';

export type CloudState =
  /** It hasn't heard from iCloud yet since the app opened. */
  | 'checking'
  /** This device and iCloud have the same. */
  | 'synced'
  /** Nobody is signed in to iCloud, or not with iCloud Drive on. */
  | 'signedOut'
  /** iCloud can't be reached. It tries again by itself. */
  | 'waiting'
  /** There is no room in their iCloud. It tries again by itself. */
  | 'full'
  /** Turned off here, or because somebody deleted what the app keeps in iCloud. Always so on Android and the web. */
  | 'off';

export type CloudOptions = {
  /** Opened with `enableChangeListener: true`, so that changes are sent as they are made. Its tables have to exist already. */
  database: SQLiteDatabase;
  /** As in the config plugin. */
  container: string;
  /** What it is kept under. Each container and zone needs its own SQLite database. */
  zone?: string;
  /** What to sync, by the name of the table. Rows are put in in this order. */
  tables: Record<string, Table>;
  /** Decides between two versions of a row. The last change wins where it says nothing. It has to say the same on every device. */
  resolve?: Resolve;
  /** After other devices have changed the database. */
  onReceive?: (tables: string[]) => void;
  /** For what isn't somebody's connection or account. It never has what is in a row. */
  onError?: (error: unknown) => void;
};

/** CloudKit takes 400. */
const MOST = 200;
/** Once somebody has stopped tapping. */
const SOON = 1000;
const RETRY = 60_000;
/** Longer than CloudKit gets (`patience`). Everything waits for an answer, so there has to be one. */
const PATIENCE = 60_000;

function answer<Answer>(asked: Promise<Answer>): Promise<Answer> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('iCloud did not answer'), { code: 'Later' })), PATIENCE);
  });
  return Promise.race([asked, late]).finally(() => clearTimeout(timer));
}

/** iOS keeps apps in /private/var, which it also calls /var. SQLite says the one and Expo the other. */
const real = (path: string) => path.replace(/^\/private(?=\/)/, '');

/** Every push wakes all that sync, and the app may sleep again once the last of them is done. */
let awake = 0;
type FetchOutcome = Parameters<NonNullable<typeof Native>['finish']>[0];
let backgroundOutcome: FetchOutcome = 'noData';

type Operation = 'account' | 'prepare' | 'download' | 'upload' | 'remove';

const codeOf = (error: unknown) => (error as { code?: Trouble } | null)?.code;

const safeCodes = new Set<Trouble>(['Gone', 'Reset', 'Expired', 'Changed', 'TooLarge', 'Full', 'Later', 'Unexpected']);

class CloudRequestError extends Error {
  readonly code: Trouble | undefined;
  readonly diagnostic: string;

  constructor(operation: Operation, error: unknown) {
    super('iCloud request failed');
    this.code = codeOf(error);
    const message = (error as { message?: unknown } | null)?.message;
    const number = typeof message === 'string' ? /\bCloudKit error (\d{1,3})\b/.exec(message)?.[1] : undefined;
    const reason =
      number ??
      (message === 'iCloud did not answer'
        ? 'timeout'
        : this.code && safeCodes.has(this.code)
          ? this.code
          : 'unexpected');
    this.diagnostic = `${operation} ${reason}`;
  }
}

async function request<Answer>(operation: Operation, asked: Promise<Answer>): Promise<Answer> {
  try {
    return await answer(asked);
  } catch (error) {
    throw new CloudRequestError(operation, error);
  }
}

export function createCloudSync({
  database,
  container,
  zone = 'Database',
  tables,
  resolve,
  onReceive,
  onError,
}: CloudOptions) {
  const place: Place = { container, zone };
  const store = openStore(database, tables, resolve, JSON.stringify([container, zone]));
  const listeners = new Set<() => void>();
  // Never used without it: `off` is all there is then.
  const ICloud = Native!;
  let state: CloudState = store.read('off') || !Native ? 'off' : 'checking';
  let diagnostic: string | null = null;
  /** Rows iCloud won't take. They stay here, and are tried again when the app next opens. */
  const refused = new Set<string>();
  const version = ({ item, at }: Item) => `${at} ${item}`;
  let subscribed: string | null = null;
  let subscribing: string | null = null;
  let generation = 0;
  let received = 0;

  function stillCurrent(expected: number) {
    if (generation !== expected) throw Object.assign(new Error('iCloud account changed'), { code: 'Later' });
  }

  function become(next: CloudState, detail: string | null = null) {
    if (next === state && detail === diagnostic) return;
    state = next;
    diagnostic = detail;
    for (const listener of listeners) listener();
  }

  /** Whatever the app does with it, syncing goes on. */
  function report(error: unknown) {
    try {
      const code = codeOf(error);
      onError?.(
        new Error(code && safeCodes.has(code) ? `expo-sqlite-icloud: ${code}` : 'expo-sqlite-icloud: sync error'),
      );
    } catch {}
  }

  /** The app can be in the middle of a transaction of its own, which ours would end. */
  async function idle() {
    while (database.isInTransactionSync()) await new Promise((done) => setTimeout(done, 20));
  }

  async function pull(current: Place, expected: number) {
    const items: Item[] = [];
    let token = store.read('token') as string | null;
    for (let more = true; more; ) {
      const page = await request('download', ICloud.pull(current, token));
      stillCurrent(expected);
      if (page.malformed) report(new Error('Malformed CloudKit record'));
      items.push(...page.items);
      ({ token, more } = page);
    }
    await idle();
    stillCurrent(expected);
    if (store.read('off')) return;
    const { changed, errors } = store.receive(items, token!);
    if (changed.length) received++;
    errors.forEach(report);
    try {
      if (changed.length) onReceive?.(changed);
    } catch (error) {
      report(error);
    }
  }

  async function push(current: Place, expected: number) {
    let most = MOST;
    for (
      let batch = store.unsent(most, refused);
      batch.length && state !== 'off';
      batch = store.unsent(most, refused)
    ) {
      try {
        await idle();
        stillCurrent(expected);
        store.sending(batch);
        await request('upload', ICloud.push(current, batch));
        await idle();
        stillCurrent(expected);
        store.sent(batch);
      } catch (error) {
        if (codeOf(error) !== 'TooLarge') throw error;
        if (batch.length > 1) {
          most = Math.ceil(batch.length / 2);
        } else {
          refused.add(version(batch[0]));
          report(error);
        }
      }
    }
  }

  /** What others did first, so that nothing newer is written over. */
  async function exchange(current: Place, expected: number) {
    for (let turn = 1; ; turn++) {
      await pull(current, expected);
      try {
        return await push(current, expected);
      } catch (error) {
        if (codeOf(error) !== 'Changed' || turn === 5) throw error;
      }
    }
  }

  async function attempt(): Promise<CloudState> {
    const expected = generation;
    const account = await request('account', ICloud.account(place));
    stillCurrent(expected);
    if (!account) return 'signedOut';
    const current = { ...place, account };
    if (store.read('account') !== account) {
      await request('prepare', ICloud.prepare(current));
      await idle();
      stillCurrent(expected);
      store.startOver(account);
    } else if (store.read('reshaped')) {
      // Asks as before first: somebody may have deleted the copy, and that mustn't be missed.
      await pull(current, expected);
      await idle();
      stillCurrent(expected);
      store.startOver(account);
    }
    await exchange(current, expected);
    if (subscribed !== account && subscribing !== account) {
      subscribing = account;
      ICloud.subscribe(current)
        .then(() => {
          if (generation === expected && subscribing === account) subscribed = account;
        })
        .catch((error) => {
          if (codeOf(error) !== 'Later') report(error);
        })
        .finally(() => {
          if (subscribing === account) subscribing = null;
        });
    }
    return 'synced';
  }

  async function remove(account: string | null) {
    if (!account) return;
    try {
      await request('remove', ICloud.remove({ ...place, account }));
    } catch (error) {
      if (codeOf(error) !== 'Gone') throw error;
    }
  }

  async function run(): Promise<CloudState | { state: 'waiting' | 'full'; detail: string }> {
    const before = store.read('account');
    try {
      try {
        return await attempt();
      } catch (error) {
        const code = codeOf(error);
        // Unless somebody else has signed in just now, whose iCloud never had any.
        if (code === 'Gone' && before && before === (await request('account', ICloud.account(place)))) {
          // Somebody deleted it in Settings, or with `deleteCopy`, and won't want it back.
          store.write('off', 1);
          return 'off';
        }
        if (code !== 'Expired' && code !== 'Reset' && code !== 'Gone') throw error;
        if (code === 'Reset') await remove(before as string | null);
        // From the start, with everything that is here: it may have been made again by another device that didn't have it all.
        store.write('account', null);
        subscribed = null;
        subscribing = null;
        return await attempt();
      }
    } catch (error) {
      const code = codeOf(error);
      const detail = error instanceof CloudRequestError ? error.diagnostic : 'sync unexpected';
      if (code === 'Full') return { state: 'full', detail };
      if (code !== 'Later' && code !== 'Changed') report(error);
      return { state: 'waiting', detail };
    }
  }

  let running: Promise<void> | null = null;
  let again = false;
  async function turns() {
    while (again && state !== 'off') {
      again = false;
      const result = await run();
      const next = typeof result === 'string' ? result : result.state;
      // It may have been turned off meanwhile.
      if (!store.read('off') || next === 'off') become(next, typeof result === 'string' ? null : result.detail);
    }
  }
  /** Fetches and sends now, one at a time. Whoever asks meanwhile gets another go after it. Never throws. */
  function sync(): Promise<void> {
    again = true;
    running ??= turns()
      .catch(report)
      .finally(() => {
        running = null;
      });
    return running;
  }

  function setEnabled(on: boolean) {
    if (!Native) return;
    store.write('off', on ? null : 1);
    // Both may have changed since, so it starts as if they had never met.
    if (on) store.write('account', null);
    become(on ? 'checking' : 'off');
    if (on) void sync();
  }

  return {
    sync,
    /** Off leaves what is in iCloud, and on this device, as it is. */
    setEnabled,
    /** Deletes what is in iCloud and turns it off, on every device. What is on them stays. Throws when iCloud can't be reached. */
    async deleteCopy({ requireAccount = false } = {}) {
      const account = Native ? await request('account', ICloud.account(place)) : null;
      if (!account && requireAccount) throw new Error('An iCloud account is required');
      if (!Native) return;
      setEnabled(false);
      await running;
      await remove(account);
    },
    getState: () => state,
    getDiagnostic: () => diagnostic,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Keeps it going while the app runs. Gives back what stops it. */
    start() {
      if (!Native) return () => {};
      let soon: ReturnType<typeof setTimeout> | undefined;
      const go = () => {
        void sync();
      };
      const wake = () => {
        const before = received;
        awake++;
        sync()
          .finally(() => {
            if (received !== before) backgroundOutcome = 'newData';
            else if (backgroundOutcome === 'noData' && (state === 'waiting' || state === 'full'))
              backgroundOutcome = 'failed';
            if (--awake === 0) {
              const outcome = backgroundOutcome;
              backgroundOutcome = 'noData';
              return ICloud.finish(outcome);
            }
          })
          .catch(report);
      };
      const listening = [
        // Leaving counts too: what was just tapped is sent before the app sleeps.
        AppState.addEventListener('change', go),
        ICloud.addListener('onICloudAccountChange', () => {
          generation++;
          subscribed = null;
          subscribing = null;
          go();
        }),
        ICloud.addListener('onICloudChange', wake),
        addDatabaseChangeListener(({ databaseFilePath, tableName }) => {
          if (tableName !== CHANGES || real(databaseFilePath) !== real(database.databasePath)) return;
          clearTimeout(soon);
          soon = setTimeout(() => {
            if (store.unsent(1, refused).length) go();
          }, SOON);
        }),
      ];
      const retry = setInterval(() => {
        if (state === 'waiting' || state === 'full') go();
      }, RETRY);
      // iOS may have opened the app for a push, before there was anybody to tell.
      wake();
      return () => {
        for (const item of listening) item.remove();
        clearTimeout(soon);
        clearInterval(retry);
      };
    },
  };
}

export type CloudSync = ReturnType<typeof createCloudSync>;

/** How it is going, for a component. */
export const useCloudState = ({ subscribe, getState }: CloudSync) => useSyncExternalStore(subscribe, getState);

/** A short support code for the last unsuccessful sync. Contains no account or row data. */
export const useCloudDiagnostic = ({ subscribe, getDiagnostic }: CloudSync) =>
  useSyncExternalStore(subscribe, getDiagnostic);
