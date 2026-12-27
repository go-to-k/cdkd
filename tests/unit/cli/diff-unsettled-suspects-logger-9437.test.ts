/**
 * `cdkd diff`'s read of a destroyUnsettled marker's suspects warns through the command's real
 * logger, whose methods read `this`: a suspect still present inside the settle window, of any type
 * the preview reads, must not crash the diff (go-to-k/cdkd#9437's integ run, phase 2c).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { unsettledSuspectReader } from '../../../src/cli/commands/diff-recursive/unsettled-suspects.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const TYPES = [
  'AWS::SNS::Subscription',
  'AWS::EC2::Route',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::SQS::Queue',
  'AWS::Logs::LogGroup',
] as const;
const ANSWERS = ['present', 'gone', 'unreadable'] as const;
const BY = ['deploy', 'destroy'] as const;

const space = TYPES.flatMap((type) =>
  ANSWERS.flatMap((answer) => BY.map((by) => ({ type, answer, by })))
);

describe("cdkd diff's suspect read logs through the real logger (#9437)", () => {
  it('covers every answer for each type', () => {
    expect(space.length).toBe(TYPES.length * ANSWERS.length * BY.length);
  });

  it.each(space)('$type, AWS answers $answer, marked by $by', async ({ type, answer, by }) => {
    // Level error: nothing is printed, yet every warn still runs the logger's own code.
    const logger = new ConsoleLogger('error');
    const warn = vi.spyOn(logger, 'warn');
    const reader = unsettledSuspectReader({
      registryFor: () =>
        ({
          getProviderFor: () => ({
            provider: {
              readCurrentState: async () => {
                if (answer === 'unreadable') throw new Error('AccessDenied');
                return answer === 'gone' ? RESOURCE_NOT_FOUND : {};
              },
            },
          }),
          getCloudControlProvider: () => ({}),
        }) as never,
      inRegion: (_region, fn) => fn(),
      stateBackend: { getState: async () => null } as never,
      logger,
    });
    const state: StackState = {
      stackName: 'S',
      region: 'us-east-1',
      version: 19,
      resources: { Res: { physicalId: 'res-1', resourceType: type, properties: {} } },
      outputs: {},
      destroyUnsettled: {
        since: Date.now(),
        inFlight: ['Res'],
        ...(by === 'deploy' && { by: 'deploy' as const }),
      },
      lastModified: 0,
    } as StackState;
    const template = { Resources: { Res: { Type: type } } } as unknown as CloudFormationTemplate;
    const refusal = await reader('S', 'us-east-1', state, template);
    expect(refusal === undefined).toBe(answer !== 'unreadable');
    expect(Object.hasOwn(state.resources, 'Res')).toBe(answer !== 'gone');
    expect(warn).toHaveBeenCalledTimes(answer === 'present' ? 1 : 0);
  });
});
