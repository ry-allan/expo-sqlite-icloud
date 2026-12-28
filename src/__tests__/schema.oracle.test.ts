/**
 * This oracle owns mixed old/new schema coexistence.
 * An older app editing a row must never clear columns it does not know about,
 * and non-null values from newer apps survive and reach a fresh newer device.
 */
import { differs, oracleProperty, pass } from '@tanstack/oracles';
import fc from 'fast-check';

import { device, meet, pretend, resetCloudFixture, SCHEMA } from './sync-fixture';

const law = 'older app edits never wipe unknown columns from newer apps';
const arbitrary = fc.record({
  initialName: fc.string({ maxLength: 30 }),
  editedName: fc.string({ maxLength: 30 }),
  colour: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
});

oracleProperty({
  id: 'schema-evolution',
  owns: ['src/store.ts#put', 'src/store.ts#lacks', 'src/store.ts#same'],
  law: {
    statement:
      'An older app editing a synced row preserves unknown columns held by newer apps, and those columns reach a third fresh newer device.',
    authority: 'README.md, Good to know (A new table or column).',
    limits: 'One older-schema device and two newer-schema devices with one added nullable column.',
  },
  histories: {
    arbitrary,
    runs: 30,
    fixedSeeds: [20261228],
    fixed: [
      {
        name: 'old app edits row with colour',
        history: { initialName: 'Read', editedName: 'Walk', colour: 'red' },
      },
      {
        name: 'old app edits row with null colour',
        history: { initialName: 'Read', editedName: 'Walk', colour: null },
      },
    ],
  },
  model({ editedName, colour }) {
    return {
      afterEdit: {
        old: [['a', editedName]],
        updated: [['a', editedName, colour]],
        fresh: [['a', editedName, colour]],
        waiting: [[], [], []],
      },
    };
  },
  async driver({ initialName, editedName, colour }, observe) {
    resetCloudFixture();
    const newer = `${SCHEMA} ALTER TABLE habits ADD COLUMN colour TEXT`;
    const old = device();
    const updated = device({ schema: newer });
    const fresh = device({ schema: newer });
    try {
      updated.db.prepare('INSERT INTO habits VALUES (?, ?, ?)').run('a', initialName, colour);
      await meet(updated, old);

      pretend(old, 1_000);
      old.db.prepare('UPDATE habits SET name = ? WHERE id = ?').run(editedName, 'a');
      await meet(old, updated, fresh);
      observe('afterEdit', {
        old: old.all('habits'),
        updated: updated.all('habits'),
        fresh: fresh.all('habits'),
        waiting: [old.waiting(), updated.waiting(), fresh.waiting()],
      });
    } finally {
      old.db.close();
      updated.db.close();
      fresh.db.close();
    }
  },
  check(_, observations, expected) {
    return (
      differs(
        'afterEdit',
        law,
        observations.find(({ checkpoint }) => checkpoint === 'afterEdit')?.value,
        expected.afterEdit,
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: 'fresh device loses colour after old edit',
      law,
      history: { fixed: 'old app edits row with colour' },
      corrupt: (trace) =>
        trace.map((event) =>
          event.checkpoint === 'afterEdit'
            ? { ...event, value: { ...(event.value as object), fresh: [['a', 'Walk', null]] } }
            : event,
        ),
    },
  ],
});
