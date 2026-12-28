/**
 * This oracle owns the privacy promise of createCloudSync for rows filtered
 * by only. It checks the SQLite databases and the cloud after all three
 * devices have synced, and again after the owner explicitly shares the row.
 *
 * owner.cloud.sync(); await peer.cloud.sync() // → peer eventually has no private row
 * await owner.cloud.sync() // → a stale public edit cannot restore the cloud copy
 * owner.db.runSync('UPDATE notes SET shared = 1'); await owner.cloud.sync()
 * // → the owner's current row is shared again
 *
 * The difficult case is a peer with a faster clock whose edit arrives after
 * the initial privacy deletion was acknowledged. For every such offline
 * edit, once all devices sync, the owner's private row survives and no
 * public copy remains. Explicitly re-sharing from the owner restores its
 * current row. The owner must come online to enforce this promise.
 */
import { differs, oracleProperty, pass } from '@tanstack/oracles';
import fc from 'fast-check';

import { apple, device, meet, pretend, resetCloudFixture } from './sync-fixture';

const law = 'the private row controls sharing';
const noteKey = JSON.stringify(['notes', 'a']);
const arbitrary = fc.record({
  peerFirst: fc.boolean(),
  peerClock: fc.integer({ min: -60_000, max: 60_000 }),
  lateClock: fc.integer({ min: -60_000, max: 120_000 }),
  privateText: fc.string({ maxLength: 40 }),
  lateText: fc.string({ maxLength: 40 }),
  edits: fc.array(fc.string({ maxLength: 40 }), { minLength: 1, maxLength: 4 }),
});

oracleProperty({
  id: 'privacy-deletion',
  owns: ['src/store.ts#take'],
  law: {
    statement:
      'For every offline edit, a row made private stays local after all devices sync, until the private owner re-shares it.',
    authority: 'README.md, Good to know, and Ryan Allan (@ry-allan), 2026-12-28.',
    limits: 'Three devices on one account. The cloud may have a public version until the private owner syncs.',
  },
  histories: {
    arbitrary,
    runs: 50,
    fixedSeeds: [20261228],
    fixed: [
      {
        name: 'peer reconnects first',
        history: {
          peerFirst: true,
          peerClock: 10_000,
          lateClock: 60_000,
          privateText: 'mine',
          lateText: 'late edit',
          edits: ['theirs'],
        },
      },
      {
        name: 'privacy deletion arrives first',
        history: {
          peerFirst: false,
          peerClock: 10_000,
          lateClock: 60_000,
          privateText: 'mine',
          lateText: 'late edit',
          edits: ['theirs'],
        },
      },
    ],
  },
  model({ privateText }) {
    const shared = { id: 'a', text: privateText, shared: 1 };
    return {
      private: {
        owner: [['a', privateText, 0]],
        peer: [],
        late: [],
        cloud: null,
        states: ['synced', 'synced', 'synced'],
      },
      shared: {
        owner: [['a', privateText, 1]],
        peer: [['a', privateText, 1]],
        late: [['a', privateText, 1]],
        cloud: shared,
        states: ['synced', 'synced', 'synced'],
      },
    };
  },
  async driver({ peerFirst, peerClock, lateClock, privateText, lateText, edits }, observe) {
    resetCloudFixture();
    const schema = 'CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT, shared INTEGER)';
    const tables = { notes: { key: ['id'], only: { shared: [1] } } };
    const [owner, peer, late] = Array.from({ length: 3 }, () => device({ schema, tables }));
    function snapshot() {
      const data = apple.zones.ann?.get(noteKey)?.data;
      return {
        owner: owner.all('notes'),
        peer: peer.all('notes'),
        late: late.all('notes'),
        cloud: data ? JSON.parse(data) : null,
        states: [owner, peer, late].map(({ cloud }) => cloud.getState()),
      };
    }

    try {
      owner.db.prepare('INSERT INTO notes VALUES (?, ?, ?)').run('a', 'original', 1);
      await meet(owner, peer, late);
      owner.db.prepare('UPDATE notes SET text = ?, shared = 0').run(privateText);
      pretend(peer, peerClock);
      for (const edit of edits) peer.db.prepare('UPDATE notes SET text = ?').run(edit);
      pretend(late, lateClock);
      late.db.prepare('UPDATE notes SET text = ?').run(lateText);
      const order = peerFirst ? [peer, owner] : [owner, peer];
      await meet(...order);
      // The third device reconnects only after the first two have exchanged changes.
      await meet(late, ...order);
      await meet(...order, late);
      observe('private', snapshot());

      owner.run('UPDATE notes SET shared = 1');
      await meet(owner, peer, late);
      observe('shared', snapshot());
    } finally {
      owner.db.close();
      peer.db.close();
      late.db.close();
    }
  },
  check(_, observations, expected) {
    return (
      differs(
        'private',
        law,
        observations.find(({ checkpoint }) => checkpoint === 'private')?.value,
        expected.private,
      ) ??
      differs('shared', law, observations.find(({ checkpoint }) => checkpoint === 'shared')?.value, expected.shared) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'a peer restores a stale public row',
      law,
      history: { fixed: 'peer reconnects first' },
      corrupt: (trace) =>
        trace.map((event) =>
          event.checkpoint === 'private'
            ? { ...event, value: { ...(event.value as object), peer: [['a', 'theirs', 1]] } }
            : event,
        ),
    },
  ],
});
