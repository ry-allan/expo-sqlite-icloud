/**
 * This oracle owns account isolation and deleteCopy permanence.
 * Switching Apple Accounts must never write into the previous account's zone,
 * and deleteCopy must turn sync off across devices without removing local rows.
 */
import { differs, oracleProperty, pass } from '@tanstack/oracles';
import fc from 'fast-check';

import { apple, device, meet, resetCloudFixture } from './sync-fixture';

const law = 'accounts stay isolated and deleteCopy turns sync off while preserving local rows';
const arbitrary = fc.record({
  annText: fc.string({ maxLength: 30 }),
  bobText: fc.string({ maxLength: 30 }),
  signOutFirst: fc.boolean(),
});

oracleProperty({
  id: 'account-and-delete',
  owns: ['src/index.ts#attempt', 'src/index.ts#run', 'src/index.ts#deleteCopy'],
  law: {
    statement:
      'Switching accounts never writes into the prior account’s zone, and deleteCopy turns sync off everywhere while keeping local rows until re-enabled.',
    authority: 'README.md (deleteCopy, Another Apple Account).',
    limits: 'Two accounts (ann, bob) and two devices on ann.',
  },
  histories: {
    arbitrary,
    runs: 25,
    fixedSeeds: [20261228],
    fixed: [
      {
        name: 'switch account directly then deleteCopy',
        history: { annText: 'Ann', bobText: 'Bob', signOutFirst: false },
      },
      {
        name: 'sign out before switching account then deleteCopy',
        history: { annText: 'Ann', bobText: 'Bob', signOutFirst: true },
      },
    ],
  },
  model({ annText, bobText, signOutFirst }) {
    return {
      afterSwitch: {
        signedOutState: signOutFirst ? 'signedOut' : 'synced',
        state: 'synced',
        annZoneSize: 1,
        bobZoneSize: 2,
        localRows: [
          ['a', annText],
          ['b', bobText],
        ],
      },
      afterDelete: {
        states: ['off', 'off'],
        zoneDeleted: true,
        oneRows: [['a', annText]],
        twoRows: [['a', annText]],
      },
      afterReenable: {
        state: 'synced',
        zoneSize: 1,
      },
    };
  },
  async driver({ annText, bobText, signOutFirst }, observe) {
    resetCloudFixture();
    const one = device();
    try {
      one.db.prepare('INSERT INTO habits VALUES (?, ?)').run('a', annText);
      await one.cloud.sync();

      let signedOutState = one.cloud.getState();
      if (signOutFirst) {
        apple.account = null;
        await one.cloud.sync();
        signedOutState = one.cloud.getState();
      }
      apple.account = 'bob';
      one.db.prepare('INSERT INTO habits VALUES (?, ?)').run('b', bobText);
      await one.cloud.sync();
      observe('afterSwitch', {
        signedOutState,
        state: one.cloud.getState(),
        annZoneSize: apple.zones.ann?.size ?? -1,
        bobZoneSize: apple.zones.bob?.size ?? -1,
        localRows: one.all('habits'),
      });
    } finally {
      one.db.close();
    }

    resetCloudFixture();
    const [alpha, beta] = [device(), device()];
    try {
      alpha.db.prepare('INSERT INTO habits VALUES (?, ?)').run('a', annText);
      await meet(alpha, beta);
      await alpha.cloud.deleteCopy();
      await meet(alpha, beta);
      observe('afterDelete', {
        states: [alpha.cloud.getState(), beta.cloud.getState()],
        zoneDeleted: apple.zones.ann === null,
        oneRows: alpha.all('habits'),
        twoRows: beta.all('habits'),
      });
      alpha.cloud.setEnabled(true);
      await alpha.cloud.sync();
      observe('afterReenable', {
        state: alpha.cloud.getState(),
        zoneSize: apple.zones.ann?.size ?? -1,
      });
    } finally {
      alpha.db.close();
      beta.db.close();
    }
  },
  check(_, observations, expected) {
    return (
      differs(
        'afterSwitch',
        law,
        observations.find(({ checkpoint }) => checkpoint === 'afterSwitch')?.value,
        expected.afterSwitch,
      ) ??
      differs(
        'afterDelete',
        law,
        observations.find(({ checkpoint }) => checkpoint === 'afterDelete')?.value,
        expected.afterDelete,
      ) ??
      differs(
        'afterReenable',
        law,
        observations.find(({ checkpoint }) => checkpoint === 'afterReenable')?.value,
        expected.afterReenable,
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'deleteCopy wipes local row',
      law,
      history: { fixed: 'switch account directly then deleteCopy' },
      corrupt: (trace) =>
        trace.map((event) =>
          event.checkpoint === 'afterDelete' ? { ...event, value: { ...(event.value as object), oneRows: [] } } : event,
        ),
    },
  ],
});
