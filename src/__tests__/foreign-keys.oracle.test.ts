/**
 * This oracle owns foreign-key safety and held-row retries in store.receive.
 * With foreign keys enabled, out-of-order parent/child arrival leaves zero
 * broken references at every sync step, held children apply once the parent
 * arrives, and concurrent parent deletions never orphan or delete a new child.
 */
import { differs, oracleProperty, pass } from '@tanstack/oracles';
import fc from 'fast-check';

import { apple, device, meet, resetCloudFixture } from './sync-fixture';

const law = 'foreign keys stay valid at every step and held children land once their parent arrives';
const arbitrary = fc.record({
  habitName: fc.string({ maxLength: 30 }),
  childDay: fc.integer({ min: 1, max: 30 }),
  concurrentDay: fc.integer({ min: 31, max: 60 }),
  value: fc.integer({ min: 0, max: 100 }),
  deleterFirst: fc.boolean(),
});

oracleProperty({
  id: 'foreign-keys',
  owns: ['src/store.ts#receive'],
  law: {
    statement:
      'PRAGMA foreign_key_check is empty after every sync step; a child arriving before its parent waits and applies once the parent arrives; a concurrent parent deletion never orphans or deletes the child.',
    authority: 'README.md, Good to know (Foreign keys).',
    limits: 'Two devices on one account with PRAGMA foreign_keys = ON.',
  },
  histories: {
    arbitrary,
    runs: 30,
    fixedSeeds: [20261228],
    fixed: [
      {
        name: 'child arrives before parent then concurrent delete',
        history: { habitName: 'Read', childDay: 1, concurrentDay: 35, value: 2, deleterFirst: true },
      },
      {
        name: 'child writer syncs before deleter',
        history: { habitName: 'Walk', childDay: 2, concurrentDay: 40, value: 3, deleterFirst: false },
      },
    ],
  },
  model({ habitName, childDay, concurrentDay, value }) {
    return {
      childOnly: { fkViolations: [], habits: [], days: [], errors: 1 },
      afterParent: { fkViolations: [], habits: [['a', habitName]], days: [['a', childDay, value]] },
      concurrent: {
        oneFkViolations: [],
        twoFkViolations: [],
        oneHabits: [],
        oneDays: [],
        twoHabits: [['a', habitName]],
        twoHasChild: [['a', concurrentDay, value]],
      },
    };
  },
  async driver({ habitName, childDay, concurrentDay, value, deleterFirst }, observe) {
    resetCloudFixture();
    const [one, two] = [device(), device()];
    try {
      const parentKey = JSON.stringify(['habits', 'a']);
      const childKey = JSON.stringify(['days', 'a', childDay]);
      apple.zones.ann = new Map([
        [
          childKey,
          {
            item: childKey,
            at: 10,
            data: JSON.stringify({ habit: 'a', day: childDay, value }),
            turn: ++apple.turn,
          },
        ],
      ]);
      await two.cloud.sync();
      // Syncing again while the child stays held must not repeat the same error.
      await two.cloud.sync();
      observe('childOnly', {
        fkViolations: two.db.prepare('PRAGMA foreign_key_check').all(),
        habits: two.all('habits'),
        days: two.all('days'),
        errors: two.errors.length,
      });

      apple.zones.ann.set(parentKey, {
        item: parentKey,
        at: 11,
        data: JSON.stringify({ id: 'a', name: habitName }),
        turn: ++apple.turn,
      });
      await two.cloud.sync();
      observe('afterParent', {
        fkViolations: two.db.prepare('PRAGMA foreign_key_check').all(),
        habits: two.all('habits'),
        days: two.all('days'),
      });

      await meet(one, two);
      one.db.prepare('DELETE FROM habits WHERE id = ?').run('a');
      two.db.prepare('INSERT INTO days VALUES (?, ?, ?)').run('a', concurrentDay, value);
      await meet(...(deleterFirst ? [one, two] : [two, one]));
      observe('concurrent', {
        oneFkViolations: one.db.prepare('PRAGMA foreign_key_check').all(),
        twoFkViolations: two.db.prepare('PRAGMA foreign_key_check').all(),
        oneHabits: one.all('habits'),
        oneDays: one.all('days'),
        twoHabits: two.all('habits'),
        twoHasChild: two.db
          .prepare('SELECT habit, day, value FROM days WHERE habit = ? AND day = ?')
          .all('a', concurrentDay)
          .map((row) => Object.values(row)),
      });
    } finally {
      one.db.close();
      two.db.close();
    }
  },
  check(_, observations, expected) {
    return (
      differs(
        'childOnly',
        law,
        observations.find(({ checkpoint }) => checkpoint === 'childOnly')?.value,
        expected.childOnly,
      ) ??
      differs(
        'afterParent',
        law,
        observations.find(({ checkpoint }) => checkpoint === 'afterParent')?.value,
        expected.afterParent,
      ) ??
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
      name: 'held child is dropped when parent arrives',
      law,
      history: { fixed: 'child arrives before parent then concurrent delete' },
      corrupt: (trace) =>
        trace.map((event) =>
          event.checkpoint === 'afterParent' ? { ...event, value: { ...(event.value as object), days: [] } } : event,
        ),
    },
  ],
});
