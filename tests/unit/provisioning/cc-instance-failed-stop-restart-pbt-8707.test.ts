/**
 * Property twin of `RunsAfterFailedUpdate` (`specs/tla/failed-update-revert/
 * CdkdFailedUpdateRevert.tla:204`, go-to-k/cdkd#8707) on the real wrapper,
 * `withFailedStopRestarted`: over random instance states before the update,
 * update outcomes, the state a failed handler leaves, interrupts and start
 * failures,
 *
 * - RunsAfterFailedUpdate: an instance `running` before a failed update that
 *   left it `stopping` / `stopped` is `running` afterwards (when the start is
 *   not refused and the update was not interrupted);
 * - the wrapper starts nothing it did not see running, and nothing after a
 *   successful update, an interrupt or a still-running instance;
 * - it always rethrows the update's own error and returns the update's value.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import {
  DescribeInstancesCommand,
  StartInstancesCommand,
  type EC2Client,
} from '@aws-sdk/client-ec2';
import { withFailedStopRestarted } from '../../../src/provisioning/cloud-control/ec2-instance-restart.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8707);
const STATES = ['pending', 'running', 'stopping', 'stopped', 'shutting-down'] as const;

describe('withFailedStopRestarted (property twin of RunsAfterFailedUpdate, #8707)', () => {
  it('holds over random scenarios', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          before: fc.constantFrom(...STATES),
          fails: fc.boolean(),
          left: fc.constantFrom('running', 'stopping', 'stopped'),
          stoppingReads: fc.integer({ min: 0, max: 3 }),
          interrupted: fc.boolean(),
          startRefused: fc.boolean(),
        }),
        async (s) => {
          let state: string = s.before;
          let stoppingReads = s.stoppingReads;
          let starts = 0;
          const client = {
            send: async (command: unknown) => {
              if (command instanceof DescribeInstancesCommand) {
                const now = state;
                if (state === 'stopping' && stoppingReads-- <= 0) state = 'stopped';
                if (state === 'pending') state = 'running';
                return { Reservations: [{ Instances: [{ State: { Name: now } }] }] };
              }
              if (command instanceof StartInstancesCommand) {
                starts++;
                if (s.startRefused) throw Object.assign(new Error('refused'), { name: 'IncorrectInstanceState' });
                state = 'pending';
                return {};
              }
              throw new Error('unexpected command');
            },
          } as unknown as EC2Client;
          const failure = s.interrupted ? new InterruptedWaitError('the update') : new Error('No attributes specified.');
          const warned: string[] = [];
          const run = async (): Promise<string> => {
            if (!s.fails) return 'ok';
            if (s.before === 'running') state = s.left;
            throw failure;
          };
          const outcome = await withFailedStopRestarted(
            {
              logicalId: 'Inst',
              physicalId: 'i-1',
              ec2: async () => client,
              warn: (m) => warned.push(m),
              debug: () => undefined,
              sleep: async () => undefined,
            },
            run
          ).then(
            (value) => ({ value }),
            (error: unknown) => ({ error })
          );

          if (!s.fails) {
            expect(outcome).toEqual({ value: 'ok' });
            expect(starts).toBe(0);
            return;
          }
          expect(outcome).toEqual({ error: failure });
          const stoppedByUpdate = s.before === 'running' && s.left !== 'running';
          if (!stoppedByUpdate || s.interrupted) {
            expect(starts).toBe(0);
            return;
          }
          expect(starts).toBe(1);
          if (s.startRefused) {
            expect(warned.at(-1)).toMatch(/aws ec2 start-instances --instance-ids i-1/);
          } else {
            expect(state).toBe('running');
          }
        }
      ),
      { seed: SEED, numRuns: 400 }
    );
  });
});
