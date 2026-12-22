import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/provisioning/create-only-properties.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-properties.js')
  >('../../../src/provisioning/create-only-properties.js');
  return { ...actual, getCreateOnlyPropertyPaths: async () => [] as string[] };
});

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { getPropertyCoverage } from '../../../src/provisioning/property-coverage.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const warn = vi.fn();
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }),
  }),
}));

describe('DiffCalculator SDK-unwired narrowing (#2750)', () => {
  const RESOURCE_TYPE = 'AWS::Logs::LogGroup';
  const DROPPED = 'ResourcePolicyDocument';
  const ALLOW_KEY = `${RESOURCE_TYPE}:${DROPPED}`;

  // The mixed-bag case needs two SDK-unwired properties; LogGroup has only one, so it uses an
  // AutoScalingGroup.
  const ASG_TYPE = 'AWS::AutoScaling::AutoScalingGroup';
  const ASG_DROPPED = 'NotificationConfiguration';
  const ASG_SIBLING = 'LaunchConfigurationName';

  const WRITTEN: Record<string, unknown> = {
    LogGroupName: 'log-group-1',
    LogGroupClass: 'STANDARD',
    RetentionInDays: 1,
  };
  const ASG_WRITTEN: Record<string, unknown> = { MinSize: '0', MaxSize: '1' };
  const POLICY = {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: { Service: 'delivery.logs.amazonaws.com' },
        Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        Resource: '*',
      },
    ],
  };

  it('PREMISE: the fixture key is SDK-unwired for this type', () => {
    const coverage = getPropertyCoverage(RESOURCE_TYPE);
    if (!coverage) throw new Error(`${RESOURCE_TYPE} lost its property-coverage record`);
    expect(coverage.sdkUnwired.has(DROPPED)).toBe(true);
  });

  it('PREMISE: the mixed-bag type has both keys as non-create-only SDK-unwired properties', () => {
    const coverage = getPropertyCoverage(ASG_TYPE);
    if (!coverage) throw new Error(`${ASG_TYPE} lost its property-coverage record`);
    expect(coverage.sdkUnwired.has(ASG_DROPPED)).toBe(true);
    expect(coverage.sdkUnwired.has(ASG_SIBLING)).toBe(true);
    expect(coverage.createOnlyDrops.has(ASG_DROPPED)).toBe(false);
    expect(coverage.createOnlyDrops.has(ASG_SIBLING)).toBe(false);
  });

  function stateWith(
    properties: Record<string, unknown>,
    provisionedBy: 'sdk' | 'cc-api',
    resourceType: string = RESOURCE_TYPE
  ): StackState {
    return {
      version: 7,
      region: 'us-east-1',
      stackName: 'log-group-stack',
      resources: {
        MyLogGroup: {
          physicalId: 'log-group-1',
          resourceType,
          properties,
          attributes: {},
          provisionedBy,
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
  }

  function templateWith(
    properties: Record<string, unknown>,
    resourceType: string = RESOURCE_TYPE
  ): CloudFormationTemplate {
    return { Resources: { MyLogGroup: { Type: resourceType, Properties: properties } } };
  }

  async function diff(
    state: StackState,
    template: CloudFormationTemplate,
    allowed?: ReadonlySet<string>,
    canonicalize?: (t: string, p: Record<string, unknown>) => Record<string, unknown>
  ) {
    const changes = await new DiffCalculator().calculateDiff(
      state,
      template,
      undefined,
      canonicalize,
      allowed
    );
    return changes.get('MyLogGroup')!;
  }

  it('reports NO_CHANGE for a record the fix already narrowed, under the flag', async () => {
    const change = await diff(
      stateWith({ ...WRITTEN }, 'sdk'),
      templateWith({ ...WRITTEN, [DROPPED]: POLICY }),
      new Set([ALLOW_KEY])
    );
    expect(change.changeType).toBe('NO_CHANGE');
  });

  it('reports NO_CHANGE for a record a PRE-FIX binary poisoned, under the flag', async () => {
    const change = await diff(
      stateWith({ ...WRITTEN, [DROPPED]: POLICY }, 'sdk'),
      templateWith({ ...WRITTEN, [DROPPED]: POLICY }),
      new Set([ALLOW_KEY])
    );
    expect(change.changeType).toBe('NO_CHANGE');
  });

  it('reports the property as ADDED once the flag is gone — even from a poisoned record', async () => {
    const change = await diff(
      stateWith({ ...WRITTEN, [DROPPED]: POLICY }, 'sdk'),
      templateWith({ ...WRITTEN, [DROPPED]: POLICY }),
      new Set()
    );
    expect(change.changeType).toBe('UPDATE');
    expect(change.propertyChanges?.map((c) => c.path)).toContain(DROPPED);
  });

  it('reports the property as ADDED with no allow set passed at all (`cdkd diff`)', async () => {
    const change = await diff(
      stateWith({ ...WRITTEN, [DROPPED]: POLICY }, 'sdk'),
      templateWith({ ...WRITTEN, [DROPPED]: POLICY })
    );
    expect(change.changeType).toBe('UPDATE');
    expect(change.propertyChanges?.map((c) => c.path)).toContain(DROPPED);
  });

  it('leaves a cc-api record alone — NO_CHANGE with no flag and the key on both sides', async () => {
    const change = await diff(
      stateWith({ ...WRITTEN, [DROPPED]: POLICY }, 'cc-api'),
      templateWith({ ...WRITTEN, [DROPPED]: POLICY }),
      new Set()
    );
    expect(change.changeType).toBe('NO_CHANGE');
  });

  it('does not narrow the DESIRED side for a cc-api record, even under the flag', async () => {
    const change = await diff(
      stateWith({ ...WRITTEN }, 'cc-api'),
      templateWith({ ...WRITTEN, [DROPPED]: POLICY }),
      new Set([ALLOW_KEY])
    );
    expect(change.changeType).toBe('UPDATE');
    expect(change.propertyChanges?.map((c) => c.path)).toContain(DROPPED);
  });

  it('does not narrow the desired side when a SIBLING drop is un-allowed', async () => {
    const change = await diff(
      stateWith({ ...ASG_WRITTEN }, 'sdk', ASG_TYPE),
      templateWith(
        {
          ...ASG_WRITTEN,
          [ASG_DROPPED]: {
            TopicARN: 'arn:aws:sns:us-east-1:123456789012:t',
            NotificationTypes: ['autoscaling:EC2_INSTANCE_LAUNCH'],
          },
          [ASG_SIBLING]: 'lc-1',
        },
        ASG_TYPE
      ),
      new Set([`${ASG_TYPE}:${ASG_DROPPED}`])
    );
    expect(change.changeType).toBe('UPDATE');
    const paths = change.propertyChanges?.map((c) => c.path) ?? [];
    expect(paths).toContain(ASG_DROPPED);
    expect(paths).toContain(ASG_SIBLING);
  });

  it('a change to a WRITTEN property is still reported under the flag', async () => {
    const change = await diff(
      stateWith({ ...WRITTEN }, 'sdk'),
      templateWith({ ...WRITTEN, RetentionInDays: 14, [DROPPED]: POLICY }),
      new Set([ALLOW_KEY])
    );
    expect(change.changeType).toBe('UPDATE');
    expect(change.propertyChanges?.map((c) => c.path)).toEqual(['RetentionInDays']);
  });

  describe('the provider-narrowing WARN keeps its own population', () => {
    const NARROWING_WARN = 'cannot be sent as declared';
    const identity = (_t: string, p: Record<string, unknown>) => p;

    it('does not fire for an opted-into drop', async () => {
      // A canonicalizer must be passed: without one the warning is never computed.
      warn.mockClear();
      await diff(
        stateWith({ ...WRITTEN }, 'sdk'),
        templateWith({ ...WRITTEN, [DROPPED]: POLICY }),
        new Set([ALLOW_KEY]),
        identity
      );
      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages.filter((m) => m.includes(NARROWING_WARN))).toEqual([]);
    });

    it('POSITIVE CONTROL: still fires when the PROVIDER hook drops a key', async () => {
      warn.mockClear();
      await diff(
        stateWith({ ...WRITTEN }, 'sdk'),
        templateWith({ ...WRITTEN, [DROPPED]: POLICY }),
        new Set([ALLOW_KEY]),
        (_t, p) => {
          const narrowed = { ...p };
          delete narrowed['LogGroupClass'];
          return narrowed;
        }
      );
      const messages = warn.mock.calls.map((c) => String(c[0]));
      const hits = messages.filter((m) => m.includes(NARROWING_WARN));
      expect(hits).toHaveLength(1);
      expect(hits[0]).toContain('LogGroupClass');
      expect(hits[0]).not.toContain(DROPPED);
    });
  });

  describe('an unrecognized key held unchanged (#3713)', () => {
    const UNKNOWN = 'CdkdTotallyNewPropertyFromTheFuture';

    it('keeps the allow-listed narrowing: NO_CHANGE', async () => {
      const change = await diff(
        stateWith({ ...WRITTEN, [UNKNOWN]: 'same' }, 'sdk'),
        templateWith({ ...WRITTEN, [UNKNOWN]: 'same', [DROPPED]: POLICY }),
        new Set([ALLOW_KEY])
      );
      expect(change.changeType).toBe('NO_CHANGE');
    });

    it('a CHANGED unknown key routes, so the drop is not narrowed: UPDATE', async () => {
      const change = await diff(
        stateWith({ ...WRITTEN, [UNKNOWN]: 'same' }, 'sdk'),
        templateWith({ ...WRITTEN, [UNKNOWN]: 'changed', [DROPPED]: POLICY }),
        new Set([ALLOW_KEY])
      );
      expect(change.changeType).toBe('UPDATE');
      expect(change.propertyChanges?.map((p) => p.path).sort()).toEqual([DROPPED, UNKNOWN].sort());
    });
  });
});
