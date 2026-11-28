/**
 * go-to-k/cdkd#7224: a rollback-orphan or superseded record this deploy wrote
 * from today's template, with no `NoEcho` position, is saved with the empty
 * `noEchoLeaves` marker (#7194), as a live record is. `cdkd scrub` then tells
 * it from a pre-v11 record once its logical id leaves the template, and does
 * not report it as unverifiable. A record the deploy did not write this run (a
 * carried one, or one of another type under the id) gains no marker.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const child = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...child, child: () => child }) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ssm: { send: vi.fn() },
  }),
}));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { markWrittenFromDeployedTemplate } from '../../../src/deployment/masked-property-fingerprints.js';
import { scrubStack } from '../../../src/cli/commands/scrub.js';
import { STATE_SCHEMA_VERSION_CURRENT, type ResourceState, type StackState } from '../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const TYPE = 'AWS::Test::Thing7224';
const PROPS = { Name: 'public-name-7224', Settings: { Mode: 'plain-mode-7224' } };
/** A stack with a `NoEcho` parameter that this resource does not read. */
const TEMPLATE = {
  Parameters: { Pw: { Type: 'String', NoEcho: true } },
  Resources: { Thing: { Type: TYPE, Properties: PROPS } },
} as unknown as CloudFormationTemplate;

function record(marked: boolean, physicalId = 'thing-7224'): ResourceState {
  const properties = structuredClone(PROPS);
  return { physicalId, resourceType: TYPE, properties: marked ? markWrittenFromDeployedTemplate(properties) : properties, attributes: {} };
}

/** The engine after a deploy that resolved `Thing` as `resolvedType`. */
function engine(resolvedType: string | undefined): DeployEngine {
  const e = new DeployEngine({} as never, {} as never, {} as never, {} as never, {} as never, { dryRun: false }, 'us-east-1');
  if (resolvedType !== undefined) {
    e.secretsRun.perResourceTemplateProps.set('Thing', PROPS);
    e.secretsRun.perResourceResolvedType.set('Thing', resolvedType);
    e.secretsRun.perResourceSecrets.set('Thing', new Map());
  }
  e.noEchoRun.constructPathTemplate = TEMPLATE;
  return e;
}

function stateWith(extra: Partial<StackState>): StackState {
  return { version: STATE_SCHEMA_VERSION_CURRENT, stackName: 'Stk7224', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 0, ...extra };
}

function saved(e: DeployEngine, state: StackState): StackState {
  return (e as unknown as { redactStateForPersist(s: StackState): StackState }).redactStateForPersist(state);
}

const orphanState = (r: ResourceState): StackState => stateWith({ orphans: [{ logicalId: 'Thing', orphanedAt: 1, state: r }] });
const supersededState = (r: ResourceState): StackState =>
  stateWith({ supersededResources: [{ logicalId: 'Thing', supersededAt: 1, state: r }] });

describe('a dropped record this deploy wrote gains the empty noEchoLeaves marker (go-to-k/cdkd#7224)', () => {
  it('an orphan the rollback minted from this deploy’s resolution', () => {
    expect(saved(engine(TYPE), orphanState(record(true))).orphans![0]!.state.noEchoLeaves).toEqual([]);
  });

  it('a superseded record whose bag this deploy wrote', () => {
    expect(saved(engine(TYPE), supersededState(record(true))).supersededResources![0]!.state.noEchoLeaves).toEqual([]);
  });

  it('not a carried record, whose bag this deploy did not write', () => {
    expect(saved(engine(TYPE), orphanState(record(false))).orphans![0]!.state).not.toHaveProperty('noEchoLeaves');
    expect(saved(engine(undefined), orphanState(record(false))).orphans![0]!.state).not.toHaveProperty('noEchoLeaves');
  });

  it('not a record of another type under the logical id this deploy resolved', () => {
    expect(saved(engine('AWS::Test::Other7224'), orphanState(record(true))).orphans![0]!.state).not.toHaveProperty(
      'noEchoLeaves'
    );
  });

  describe('cdkd scrub, once the logical id has left the template', () => {
    const stateBackend = {
      getState: vi.fn(),
      saveState: vi.fn(),
      purgeNoncurrentVersions: vi.fn(),
      listStacks: vi.fn(),
    };
    const lockManager = { acquireLockWithRetry: vi.fn(async () => undefined), releaseLock: vi.fn(async () => undefined) };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    /** Today's template: the `NoEcho` parameter stays, `Thing` is gone. */
    const today = { Parameters: TEMPLATE.Parameters, Resources: { Other: { Type: 'AWS::Test::Kept7224', Properties: {} } } };

    beforeEach(() => {
      vi.clearAllMocks();
      stateBackend.saveState.mockResolvedValue('etag-2');
      stateBackend.purgeNoncurrentVersions.mockResolvedValue(undefined);
      stateBackend.listStacks.mockResolvedValue([]);
    });

    async function unverifiable(state: StackState): Promise<number> {
      stateBackend.getState.mockResolvedValue({ state, etag: 'etag-1' });
      const result = await scrubStack({ stackName: 'Stk7224', template: today } as never, 'us-east-1', stateBackend as never, lockManager as never, {
        dryRun: true,
        logger: logger as never,
      });
      return result.unverifiableNoEchoRecords ?? 0;
    }

    it('does not report the record this cdkd wrote', async () => {
      // Round-tripped through JSON, as S3 stores it.
      const stored = JSON.parse(JSON.stringify(saved(engine(TYPE), orphanState(record(true))))) as StackState;
      expect(await unverifiable(stored)).toBe(0);
      const storedSuperseded = JSON.parse(JSON.stringify(saved(engine(TYPE), supersededState(record(true))))) as StackState;
      expect(await unverifiable(storedSuperseded)).toBe(0);
    });

    it('still reports a record with no marker (a pre-v11 one)', async () => {
      expect(await unverifiable(orphanState(record(false)))).toBe(1);
    });
  });
});
