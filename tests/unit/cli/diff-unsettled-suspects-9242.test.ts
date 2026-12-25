/**
 * go-to-k/cdkd#9242: `cdkd diff` reads a destroyUnsettled marker's suspects in AWS as the deploy
 * does, so a record of a resource a killed rollback (or destroy, or deploy) deleted previews as a
 * create, and a suspect it cannot read is the deploy's refusal (exit 3).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { unsettledSuspectReader } from '../../../src/cli/commands/diff-recursive/unsettled-suspects.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::SQS::Queue';

const state = (): StackState => ({
  stackName: 'S',
  region: 'us-east-1',
  version: 19,
  resources: {
    Gone: { physicalId: 'gone-1', resourceType: TYPE, properties: {} },
    Live: { physicalId: 'live-1', resourceType: TYPE, properties: {} },
    Other: { physicalId: 'other-1', resourceType: TYPE, properties: {} },
  },
  outputs: {},
  destroyUnsettled: { since: Date.now(), inFlight: ['Gone', 'Live'], by: 'deploy' },
  lastModified: 0,
});

const template = {
  Resources: { Gone: { Type: TYPE }, Live: { Type: TYPE }, Other: { Type: TYPE } },
} as unknown as CloudFormationTemplate;

function readerWith(read: (physicalId: string) => Promise<unknown>) {
  const readCurrentState = vi.fn(read);
  const regions: string[] = [];
  const reader = unsettledSuspectReader({
    registryFor: () =>
      ({
        getProviderFor: () => ({ provider: { readCurrentState } }),
        getCloudControlProvider: () => ({}),
      }) as never,
    inRegion: (region, fn) => {
      regions.push(region);
      return fn();
    },
    stateBackend: { getState: async () => null } as never,
    logger: { debug: vi.fn(), warn: vi.fn() },
  });
  return { reader, readCurrentState, regions };
}

describe('cdkd diff reads a marker\'s suspects as the deploy does (#9242)', () => {
  it('drops a suspect AWS reports gone, so the preview creates it; keeps the rest', async () => {
    const { reader, readCurrentState, regions } = readerWith(async (id) =>
      id === 'gone-1' ? RESOURCE_NOT_FOUND : {}
    );
    const s = state();
    expect(await reader('S', 'eu-west-1', s, template)).toBeUndefined();
    expect(Object.keys(s.resources).sort()).toEqual(['Live', 'Other']);
    expect(readCurrentState.mock.calls.map((c) => c[0]).sort()).toEqual(['gone-1', 'live-1']);
    expect(regions).toEqual(['eu-west-1']);
  });

  it("answers the deploy's refusal for a declared suspect it cannot read", async () => {
    const { reader } = readerWith(async () => {
      throw new Error('AccessDenied');
    });
    const s = state();
    expect(await reader('S', 'us-east-1', s, template)).toContain(
      'cdkd could not read whether these resources it may have deleted still exist'
    );
    expect(Object.keys(s.resources).sort()).toEqual(['Gone', 'Live', 'Other']);
  });

  it('CONTROL: no marker reads nothing', async () => {
    const { reader, readCurrentState } = readerWith(async () => RESOURCE_NOT_FOUND);
    const { destroyUnsettled: _marker, ...unmarked } = state();
    expect(await reader('S', 'us-east-1', unmarked as StackState, template)).toBeUndefined();
    expect(readCurrentState).not.toHaveBeenCalled();
  });
});
