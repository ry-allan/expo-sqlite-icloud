/**
 * This oracle owns causal last-write-wins convergence for createCloudSync.
 * It checks that an edit made after receiving a row beats an earlier edit
 * even when the earlier device's clock is skewed far into the future, and
 * that two concurrent edits converge regardless of who syncs first.
 */
import { differs, oracleProperty, pass } from '@tanstack/oracles';
import fc from 'fast-check';

import { apple, device, meet, pretend, resetCloudFixture } from './sync-fixture';

const law = 'causal edits win regardless of clock skew, and concurrent edits converge';
const arbitrary = fc.record({
  skewMs: fc.integer({ min: 0, max: 100_000_000 }),
  deltaMs: fc.integer({ min: 1_000, max: 60_000 }),
  firstBack: fc.boolean(),
  initial: fc.string({ maxLength: 30 }),
  aheadText: fc.string({ maxLength: 30 }),
  causalText: fc.string({ maxLength: 30 }),
  olderText: fc.string({ maxLength: 30 }),
  newerText: fc.string({ maxLength: 30 }),
});

oracleProperty({
  id: 'causal-lww',
  owns: ['src/store.ts#take', 'src/store.ts#mark'],
  law: {
    statement:
      'A change made after receiving a row always wins over the earlier row regardless of clock skew, and concurrent edits converge to the newer write regardless of sync order.',
    authority: 'README.md, Good to know (Clocks).',
    limits: 'Two devices on one account syncing a single table without a custom resolve function.',
  },
  histories: {
    arbitrary,
    runs: 35,
    fixedSeeds: [20261228],
    fixed: [
      {
        name: 'clock years ahead then causal edit',
        history: {
          skewMs: 100_000_000,
          deltaMs: 5_000,
          firstBack: true,
          initial: 'Read',
          aheadText: 'Ahead',
          causalText: 'Causal',
          olderText: 'Older',
          newerText: 'Newer',
        },
      },
      {
        name: 'older reconnects first',
        history: {
          skewMs: 1_000,
          deltaMs: 2_000,
          firstBack: false,
          initial: 'Read',
          aheadText: 'Ahead',
          causalText: 'Causal',
          olderText: 'Older',
          newerText: 'Newer',
        },
      },
    ],
  },
  model({ causalText, newerText }) {
    return {
      causal: {
        one: [['a', causalText]],
        two: [['a', causalText]],
        waiting: [[], []],
      },
      concurrent: {
        one: [['a', newerText]],
        two: [['a', newerText]],
        waiting: [[], []],
      },
    };
  },
  async driver({ skewMs, deltaMs, firstBack, initial, aheadText, causalText, olderText, newerText }, observe) {
    resetCloudFixture();
    const [one, two] = [device(), device()];
    const snapshot = () => ({
      one: one.all('habits'),
      two: two.all('habits'),
      waiting: [one.waiting(), two.waiting()],
    });
    try {
      one.db.prepare('INSERT INTO habits VALUES (?, ?)').run('a', initial);
      await meet(one, two);

      pretend(one, skewMs);
      one.db.prepare('UPDATE habits SET name = ? WHERE id = ?').run(aheadText, 'a');
      await meet(one, two);

      // Device two has no added clock skew; hearing of aheadText must advance its clock past it.
      two.db.prepare('UPDATE habits SET name = ? WHERE id = ?').run(causalText, 'a');
      await meet(two, one);
      observe('causal', snapshot());

      const base = Math.max(
        Number(one.db.prepare("SELECT value FROM _icloud_meta WHERE key = 'clock'").get()?.value ?? 0),
        Number(two.db.prepare("SELECT value FROM _icloud_meta WHERE key = 'clock'").get()?.value ?? 0),
      );
      one.db.prepare("UPDATE _icloud_meta SET value = ? WHERE key = 'clock'").run(base + 1_000);
      two.db.prepare("UPDATE _icloud_meta SET value = ? WHERE key = 'clock'").run(base + 1_000 + deltaMs);
      one.db.prepare('UPDATE habits SET name = ? WHERE id = ?').run(olderText, 'a');
      two.db.prepare('UPDATE habits SET name = ? WHERE id = ?').run(newerText, 'a');
      await meet(...(firstBack ? [one, two] : [two, one]));
      observe('concurrent', snapshot());
      apple.zones = {};
    } finally {
      one.db.close();
      two.db.close();
    }
  },
  check(_, observations, expected) {
    return (
      differs('causal', law, observations.find(({ checkpoint }) => checkpoint === 'causal')?.value, expected.causal) ??
      differs(
        'concurrent',
        law,
        observations.find(({ checkpoint }) => checkpoint === 'concurrent')?.value,
        expected.concurrent,
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'skewed clock blocks causal edit',
      law,
      history: { fixed: 'clock years ahead then causal edit' },
      corrupt: (trace) =>
        trace.map((event) =>
          event.checkpoint === 'causal'
            ? { ...event, value: { ...(event.value as object), one: [['a', 'Ahead']] } }
            : event,
        ),
    },
  ],
});
