/** Skipped unless event-loop-watchdog.test.ts spawns it with CDKD_EVENT_LOOP_WATCHDOG_FIXTURE=1. */
import type { DBInstance } from '@aws-sdk/client-rds';
import { describe, expect, it } from 'vite-plus/test';

import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';

const SHORT_TIMEOUT_MS = 1_000;

function providerReading(sleep: () => Promise<void>): {
  provider: RDSProvider;
  reads: () => number;
} {
  const provider = new RDSProvider();
  let count = 0;
  const seams = provider as unknown as {
    describeDBInstance: (id: string) => Promise<DBInstance | undefined>;
    sleep: (ms: number) => Promise<void>;
  };
  seams.describeDBInstance = async () => {
    count += 1;
    return { DBInstanceIdentifier: 'db-1', DBInstanceStatus: 'modifying' };
  };
  seams.sleep = sleep;
  return { provider, reads: () => count };
}

describe.runIf(process.env.CDKD_EVENT_LOOP_WATCHDOG_FIXTURE === '1')(
  'event-loop watchdog fixture',
  () => {
    it('control: a wait the third read satisfies passes', async () => {
      const { provider, reads } = providerReading(async () => {});
      await provider.waitForInstanceState('Db', 'db-1', () => reads() >= 3, 'port change');
      expect(reads()).toBe(3);
    });

    it(
      'control: a never-satisfied wait whose sleep yields fails at the test timeout',
      async () => {
        const { provider } = providerReading(() => new Promise((resolve) => setImmediate(resolve)));
        await provider.waitForInstanceState('Db', 'db-1', () => false, 'port change');
      },
      SHORT_TIMEOUT_MS
    );

    it(
      'hang: a never-satisfied wait whose sleep resolves at once',
      async () => {
        const { provider } = providerReading(async () => {});
        await provider.waitForInstanceState('Db', 'db-1', () => false, 'port change');
      },
      SHORT_TIMEOUT_MS
    );

    // Run alone (`-t leak`): it kills the worker. Not awaiting the wait is deliberate.
    it('leak: a never-satisfied wait the test throws before awaiting', () => {
      const { provider } = providerReading(async () => {});
      void provider.waitForInstanceState('Db', 'db-1', () => false, 'port change');
      throw new Error('the test failed before awaiting its wait');
    });
  }
);
