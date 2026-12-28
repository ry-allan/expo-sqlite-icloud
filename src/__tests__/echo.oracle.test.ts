/**
 * This oracle owns echo suppression and same-millisecond collision handling.
 * A device's own echoed change must not trigger onReceive, while another
 * device's change arriving with the exact same timestamp must still apply.
 */
import { differs, oracleProperty, pass } from '@tanstack/oracles';
import fc from 'fast-check';

import { apple, device, resetCloudFixture } from './sync-fixture';

const law = 'own echoes are ignored, same-millisecond peer writes are applied';
const habitKey = JSON.stringify(['habits', 'a']);
const arbitrary = fc
  .record({
    localText: fc.string({ minLength: 1, maxLength: 30 }),
    peerText: fc.string({ minLength: 1, maxLength: 30 }),
  })
  .filter(({ localText, peerText }) => localText !== peerText);

oracleProperty({
  id: 'echo-and-collision',
  owns: ['src/store.ts#take', 'src/store.ts#sending', 'src/store.ts#sent'],
  law: {
    statement:
      'Pulling back a device’s own acknowledged write never triggers onReceive, while a different device’s write with the exact same timestamp on a still-pending row is applied.',
    authority: 'src/store.ts#take and README.md (onReceive).',
    limits: 'Single row on one account with a simulated same-millisecond push race.',
  },
  histories: {
    arbitrary,
    runs: 30,
    fixedSeeds: [20261228],
    fixed: [
      {
        name: 'same-ms peer edit wins over failed local push',
        history: { localText: 'Mine', peerText: 'Theirs' },
      },
    ],
  },
  model({ localText, peerText }) {
    return {
      echo: {
        rows: [['a', `${localText}!`]],
        received: [],
        waiting: [],
        echoCount: 0,
        resolveCalls: 0,
      },
      collision: {
        rows: [['a', peerText]],
        received: [['habits']],
        waiting: [],
      },
    };
  },
  async driver({ localText, peerText }, observe) {
    resetCloudFixture();
    let resolveCalls = 0;
    const one = device({
      resolve: () => {
        resolveCalls++;
        return undefined;
      },
    });
    try {
      one.db.prepare('INSERT INTO habits VALUES (?, ?)').run('a', localText);
      await one.cloud.sync();
      // Edit locally before pulling the echo so mine !== theirs; echo suppression must skip resolve.
      one.db.prepare('UPDATE habits SET name = ? WHERE id = ?').run(`${localText}!`, 'a');
      await one.cloud.sync();
      // Pull the second write's own echo so _icloud_echo is emptied too.
      await one.cloud.sync();
      observe('echo', {
        rows: one.all('habits'),
        received: one.received,
        waiting: one.waiting(),
        echoCount: Number(one.db.prepare('SELECT COUNT(*) AS count FROM _icloud_echo').get()?.count ?? -1),
        resolveCalls,
      });

      resetCloudFixture();
      const localEdit = device();
      try {
        await localEdit.cloud.sync();
        localEdit.db.prepare('INSERT INTO habits VALUES (?, ?)').run('a', localText);
        // Fail right after store.sending() writes _icloud_echo, leaving the row pending in _icloud_changes.
        apple.before.push = () => {
          delete apple.before.push;
          throw Object.assign(new Error('offline'), { code: 'Later' });
        };
        await localEdit.cloud.sync();
        const waiting = localEdit.db.prepare('SELECT at FROM _icloud_changes WHERE item = ?').get(habitKey) as {
          at: number;
        };
        const zone = apple.zones.ann!;
        zone.set(habitKey, {
          item: habitKey,
          at: waiting.at,
          data: JSON.stringify({ id: 'a', name: peerText }),
          turn: ++apple.turn,
        });
        await localEdit.cloud.sync();
        observe('collision', {
          rows: localEdit.all('habits'),
          received: localEdit.received,
          waiting: localEdit.waiting(),
        });
      } finally {
        localEdit.db.close();
      }
    } finally {
      one.db.close();
    }
  },
  check(_, observations, expected) {
    return (
      differs('echo', law, observations.find(({ checkpoint }) => checkpoint === 'echo')?.value, expected.echo) ??
      differs(
        'collision',
        law,
        observations.find(({ checkpoint }) => checkpoint === 'collision')?.value,
        expected.collision,
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'peer write dropped as own echo',
      law,
      history: { fixed: 'same-ms peer edit wins over failed local push' },
      corrupt: (trace) =>
        trace.map((event) =>
          event.checkpoint === 'collision' ? { ...event, value: { rows: [['a', 'Mine']], received: [] } } : event,
        ),
    },
  ],
});
