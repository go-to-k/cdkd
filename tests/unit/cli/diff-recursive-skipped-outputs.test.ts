import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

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
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { skippedOutputDigest } from '../../../src/analyzer/skipped-outputs.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const SECRET_REF = '{{resolve:secretsmanager:cdkd/db:SecretString:missing}}';

function template(): CloudFormationTemplate {
  return {
    Parameters: { Env: { Type: 'String', Default: 'dev' } },
    Conditions: {
      IsDev: { 'Fn::Equals': [{ 'Fn::Sub': ['${E}', { E: { Ref: 'Env' } }] }, 'dev'] },
    },
    Resources: { A: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
    Outputs: {
      NeverResolved: { Value: SECRET_REF },
      Fine: { Value: 'fine' },
    },
  };
}

/** Use Ref, not Fn::GetAtt: resolving an attribute absent from state calls the SDK. */
function refTemplate(resourceValue = 'x'): CloudFormationTemplate {
  const t = template();
  t.Resources['A']!.Properties = { Value: resourceValue };
  t.Outputs!['NeverResolved'] = { Value: { 'Fn::Sub': 'endpoint-${A}' } };
  return t;
}

function state(skippedOutputs?: Record<string, string>): StackState {
  return {
    stackName: 'S',
    region: 'us-east-1',
    version: 9,
    resources: {
      A: {
        physicalId: 'pid',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Value: 'x' },
        attributes: {},
        dependencies: [],
      },
    },
    outputs: { Fine: 'fine' },
    exportNames: [],
    ...(skippedOutputs && { skippedOutputs }),
    lastModified: 0,
  };
}

const backend = {
  getState: async () => null,
} as unknown as S3StateBackend;

async function diff(s: StackState, tpl: CloudFormationTemplate) {
  return computeStackDiff(s, tpl, 'us-east-1', 'S', backend, new DiffCalculator());
}

describe('computeStackDiff threads skippedOutputs (issue #2740)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('CONTROL: with no record, the never-resolved secret output previews as an ADD', async () => {
    const { changes, outputChanges } = await diff(state(), template());
    expect([...changes.values()].every((c) => c.changeType === 'NO_CHANGE')).toBe(true);
    expect(outputChanges).toEqual([
      { name: 'NeverResolved', changeType: 'ADD', newValue: SECRET_REF, isExport: false },
    ]);
  });

  it('with the record the last deploy wrote, the unchanged stack reports NO outputs delta and no warning', async () => {
    const record = { NeverResolved: skippedOutputDigest(template(), 'NeverResolved') };
    const { outputChanges } = await diff(state(record), template());
    expect(outputChanges).toEqual([]);
    expect(getLogger().warn).not.toHaveBeenCalled();
  });

  it('leaves the template it was handed byte-identical, so no resolution can reach the digest', async () => {
    const handedIn = template();
    const pristine = structuredClone(handedIn);
    await diff(state(), handedIn);
    expect(handedIn).toEqual(pristine);
  });

  it('does NOT bind a record whose output references a resource this deploy will CHANGE', async () => {
    const record = { NeverResolved: skippedOutputDigest(refTemplate(), 'NeverResolved') };
    const { changes, outputChanges } = await diff(state(record), refTemplate('CHANGED'));
    expect([...changes.values()].some((c) => c.changeType === 'UPDATE')).toBe(true);
    expect(outputChanges.map((c) => [c.name, c.changeType, c.newValue])).toEqual([
      ['NeverResolved', 'ADD', 'endpoint-pid'],
    ]);
  });

  it('...and still BINDS when that resource is unchanged, so no row appears', async () => {
    const record = { NeverResolved: skippedOutputDigest(refTemplate(), 'NeverResolved') };
    const { changes, outputChanges } = await diff(state(record), refTemplate());
    expect([...changes.values()].every((c) => c.changeType === 'NO_CHANGE')).toBe(true);
    expect(outputChanges).toEqual([]);
    expect(getLogger().warn).not.toHaveBeenCalled();
  });

  it('a genuinely changed sibling still renders beside the suppressed key (the section is not suppressed)', async () => {
    const record = { NeverResolved: skippedOutputDigest(template(), 'NeverResolved') };
    const s = state(record);
    s.outputs = { Fine: 'fine-before' };
    const { outputChanges } = await diff(s, template());
    expect(outputChanges.map((c) => [c.name, c.changeType])).toEqual([['Fine', 'MODIFY']]);
  });

  it('a record whose digest no longer matches today\x27s template is the ordinary ADD again', async () => {
    const stale = { NeverResolved: 'not-the-digest-of-this-template' };
    const { outputChanges } = await diff(state(stale), template());
    expect(outputChanges.map((c) => [c.name, c.changeType])).toEqual([['NeverResolved', 'ADD']]);
  });
});
