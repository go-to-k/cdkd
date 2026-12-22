import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// Inert client: the create-only DescribeType prefetch reads the process-global AWS client factory.
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('../deployment/_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

import { getLogger } from '../../../src/utils/logger.js';
import { buildDiffTree } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { skippedOutputDigest } from '../../../src/analyzer/skipped-outputs.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const STACK = 'S';
const REGION = 'us-east-1';

function template(): CloudFormationTemplate {
  return {
    Resources: { A: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
    Outputs: { Endpoint: { Value: 'https://endpoint' } },
  };
}

function record(outputs: unknown, extra: Partial<StackState> = {}): StackState {
  return {
    stackName: STACK,
    region: REGION,
    version: 10,
    resources: {
      A: {
        physicalId: 'pid',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Value: 'x' },
        attributes: {},
        dependencies: [],
      },
    },
    outputs: outputs as StackState['outputs'],
    lastModified: 0,
    ...extra,
  };
}

function backendHolding(states: Record<string, StackState>): S3StateBackend {
  return {
    getState: async (stackName: string) => {
      const state = states[stackName];
      return state ? { state, etag: 'fake' } : null;
    },
  } as unknown as S3StateBackend;
}

async function diff(
  state: StackState,
  tpl: CloudFormationTemplate = template(),
  extra: { children?: Record<string, StackState>; recursive?: boolean } = {}
) {
  return buildDiffTree({
    stackName: STACK,
    displayName: STACK,
    region: REGION,
    template: tpl,
    nestedTemplates: {},
    recursive: extra.recursive ?? false,
    stateBackend: backendHolding({ [STACK]: state, ...(extra.children ?? {}) }),
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
  });
}

function warnings(): string {
  return (getLogger().warn as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .map((args) => String(args[0]))
    .join('\n');
}

describe('cdkd diff over a malformed outputs bag (issue go-to-k/cdkd#3189)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('invents no REMOVE row from a string, and previews the template output as an ADD', async () => {
    const node = await diff(record('SECRET-abcdef'));
    expect(node.outputChanges.map((c) => [c.name, c.changeType])).toEqual([
      ['Endpoint', 'ADD'],
    ]);
  });

  it('invents no REMOVE row from a list either', async () => {
    const node = await diff(record(['one', 'two', 'three']));
    expect(node.outputChanges.map((c) => c.changeType)).toEqual(['ADD']);
  });

  it('WARNS, naming the stack, the container and what continuing empty means', async () => {
    await diff(record('abcdef'));
    const text = warnings();
    expect(text).toContain(`State for S (us-east-1) has no readable 'outputs' map`);
    expect(text).toContain('is reported as an ADD');
    expect(text).toContain(`cdkd state show S --stack-region us-east-1 --json`);
    expect(text).not.toContain(`has no readable 'resources' map`);
  });

  it('warns about BOTH containers when both are malformed, once each', async () => {
    const node = await diff(
      record('abcdef', { resources: 'xy' as unknown as StackState['resources'] })
    );
    const text = warnings();
    expect(text).toContain(`has no readable 'outputs' map`);
    expect(text).toContain(`has no readable 'resources' map`);
    expect(getLogger().warn).toHaveBeenCalledTimes(2);
    expect([...node.changes.values()].map((c) => [c.logicalId, c.changeType])).toEqual([
      ['A', 'CREATE'],
    ]);
  });

  it('does NOT throw on a null bag whose stack carries a skipped-output record', async () => {
    const tpl = template();
    const state = record(null, {
      skippedOutputs: { Endpoint: skippedOutputDigest(tpl, 'Endpoint') },
    });
    const node = await diff(state, tpl);
    expect(node.outputChanges).toEqual([]);
    expect(warnings()).toContain(`has no readable 'outputs' map`);
  });

  describe('a malformed `exportNames` (issue go-to-k/cdkd#3192)', () => {
    function mergeReachingTemplate(): CloudFormationTemplate {
      return {
        Conditions: { Never: { 'Fn::Equals': ['a', 'b'] } },
        Resources: { A: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
        Outputs: {
          // GetAtt on an undeclared id sets `resolutionFailed`, which routes into
          // mergeNoChangeOutputs.
          Endpoint: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] } },
        },
      } as unknown as CloudFormationTemplate;
    }

    for (const [label, names] of [
      ['a string', 'abc'],
      ['null', null],
      ['a number', 5],
      ['an object', { Good: true }],
    ] as const) {
      it(`does not die with a bare TypeError when exportNames is ${label}`, async () => {
        const state = record({ Good: 'g' }, {
          exportNames: names as unknown as string[],
        });
        const node = await diff(state, mergeReachingTemplate());
        expect(node).toBeDefined();
        expect(
          node.outputChanges.filter((c) => c.isExport).map((c) => c.name),
          'a corrupt exportNames was read as the legacy every-key rule'
        ).toEqual([]);
        expect(warnings(), `no warning named the damaged exportNames (${label})`).toContain(
          `has an unusable 'exportNames' list`
        );
        expect(warnings()).toContain(STACK);
      });
    }

    it('FLOOR: a healthy exportNames still marks its key as an export', async () => {
      const tpl = {
        Resources: { A: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
        Outputs: {
          Endpoint: { Value: 'https://endpoint', Export: { Name: 'S-Endpoint' } },
        },
      } as unknown as CloudFormationTemplate;
      const node = await diff(record({}, { exportNames: [] }), tpl);
      expect(node.outputChanges.filter((c) => c.isExport).map((c) => c.name)).toEqual([
        'S-Endpoint',
      ]);
    });
  });

  it('FLOOR: a healthy bag diffs exactly as before and says NOTHING', async () => {
    const node = await diff(record({ Endpoint: 'https://old', Gone: 'g' }));
    expect(node.outputChanges.map((c) => [c.name, c.changeType])).toEqual([
      ['Endpoint', 'MODIFY'],
      ['Gone', 'REMOVE'],
    ]);
    expect(node.outputChanges.find((c) => c.name === 'Gone')?.oldValue).toBe('g');
    expect(getLogger().warn).not.toHaveBeenCalled();
  });

  it('FLOOR: an unchanged healthy bag reports no delta and no warning', async () => {
    const node = await diff(record({ Endpoint: 'https://endpoint' }));
    expect(node.outputChanges).toEqual([]);
    expect(getLogger().warn).not.toHaveBeenCalled();
  });

  it('FLOOR: an ABSENT bag is read as empty SILENTLY — a record cdkd itself writes', async () => {
    const state = record(undefined);
    const node = await diff(state);
    expect(node.outputChanges.map((c) => [c.name, c.changeType])).toEqual([
      ['Endpoint', 'ADD'],
    ]);
    expect(getLogger().warn).not.toHaveBeenCalled();
    expect(state.outputs).toBeUndefined();
  });

  it('a DELETED nested child with a malformed bag: no phantom rows, warning names the CHILD', async () => {
    const parent = record({ Endpoint: 'https://endpoint' });
    parent.resources['Child'] = {
      physicalId: 'child-pid',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
      attributes: {},
      dependencies: [],
    };
    const child = record('abcdef');
    child.stackName = `${STACK}~Child`;

    const node = await diff(parent, template(), {
      recursive: true,
      children: { [`${STACK}~Child`]: child },
    });

    expect(node.outputChanges).toEqual([]);
    const childNode = node.children.find((c) => c.stackName === `${STACK}~Child`);
    expect(childNode).toBeDefined();
    expect(childNode!.outputChanges).toEqual([]);

    const text = warnings();
    expect(text).toContain(`State for '${STACK}~Child' (us-east-1) has no readable 'outputs' map`);
    expect(text).not.toContain(`State for ${STACK} (us-east-1) has no readable 'outputs' map`);
    expect(getLogger().warn).toHaveBeenCalledTimes(1);
  });
});
