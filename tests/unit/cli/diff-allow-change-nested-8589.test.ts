/**
 * go-to-k/cdkd#8589: `cdkd diff --recursive --fail-on any-change` with
 * `--allow-change` and `cdkd deploy --require-approval any-change` with the
 * same rules must agree on a parent stack: a nested-stack row's update stands
 * for its child's changes, which the child's own node (or engine) checks.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import {
  changeChecks,
  checkAllowedChanges,
} from '../../../src/cli/commands/diff-recursive/allow-change.js';
import type { DiffTreeNode } from '../../../src/cli/commands/diff-recursive/types.js';
import { requireDeploymentApproval } from '../../../src/deployment/deployment-approval.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

const NESTED = 'AWS::CloudFormation::Stack';
const FN = 'AWS::Lambda::Function';
const RULES = ['AWS::Lambda::Function#Code'];

type Row = { change: ResourceChange; record?: ResourceState };

const pc = (path: string, oldValue: unknown, newValue: unknown) => ({
  path,
  oldValue,
  newValue,
  requiresReplacement: false,
});
const record = (resourceType: string, properties: Record<string, unknown> = {}): ResourceState =>
  ({ physicalId: 'p', resourceType, properties }) as ResourceState;

/** Every shape a parent's row can take, each with a distinct logical id. */
const ROWS: Record<string, Row> = {
  nestedUpdate: {
    change: {
      logicalId: 'Inner',
      changeType: 'UPDATE',
      resourceType: NESTED,
      propertyChanges: [pc('TemplateURL', 'a', 'b')],
    },
    record: record(NESTED, { TemplateURL: 'a' }),
  },
  nestedParametersUpdate: {
    change: {
      logicalId: 'InnerParams',
      changeType: 'UPDATE',
      resourceType: NESTED,
      propertyChanges: [pc('Parameters', { A: '1' }, { A: '2' })],
    },
    record: record(NESTED, { Parameters: { A: '1' } }),
  },
  nestedAttributeUpdate: {
    change: {
      logicalId: 'InnerAttr',
      changeType: 'UPDATE',
      resourceType: NESTED,
      propertyChanges: [],
      attributeChanges: [{ attribute: 'DeletionPolicy', oldValue: undefined, newValue: 'Retain' }],
    },
    record: record(NESTED),
  },
  // The template turns another resource into a nested stack: a replacement.
  typeSwap: {
    change: {
      logicalId: 'Swapped',
      changeType: 'UPDATE',
      resourceType: NESTED,
      propertyChanges: [pc('TemplateURL', undefined, 'b')],
    },
    record: record('AWS::SNS::Topic'),
  },
  nestedCreate: {
    change: { logicalId: 'InnerNew', changeType: 'CREATE', resourceType: NESTED },
  },
  nestedDelete: {
    change: { logicalId: 'InnerGone', changeType: 'DELETE', resourceType: NESTED },
    record: record(NESTED),
  },
  allowedCode: {
    change: {
      logicalId: 'Fn',
      changeType: 'UPDATE',
      resourceType: FN,
      propertyChanges: [pc('Code', { ZipFile: 'v1' }, { ZipFile: 'v2' })],
    },
    record: record(FN, { Code: { ZipFile: 'v1' } }),
  },
  otherUpdate: {
    change: {
      logicalId: 'Fn2',
      changeType: 'UPDATE',
      resourceType: FN,
      propertyChanges: [pc('MemorySize', 128, 256)],
    },
    record: record(FN, { MemorySize: 128 }),
  },
};
const NESTED_IDS = new Set(
  Object.values(ROWS)
    .filter(({ change }) => change.resourceType === NESTED)
    .map(({ change }) => change.logicalId)
);

function plan(names: readonly string[]) {
  const rows = names.map((name) => ROWS[name]!);
  const resources = Object.fromEntries(
    rows.flatMap(({ change, record: r }) => (r ? [[change.logicalId, r]] : []))
  );
  const state = {
    version: 18,
    stackName: 'S',
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template: CloudFormationTemplate = {
    Resources: Object.fromEntries(
      rows
        .filter(({ change }) => change.changeType !== 'DELETE')
        .map(({ change }) => [change.logicalId, { Type: change.resourceType, Properties: {} }])
    ),
  };
  return { changes: rows.map(({ change }) => change), state, template };
}

async function diffFails(
  names: readonly string[],
  checked: ReadonlySet<string> | undefined
): Promise<boolean> {
  const { changes, state, template } = plan(names);
  const checks = changeChecks(
    'S',
    new Map(changes.map((c) => [c.logicalId, c])),
    state,
    template,
    (text) => text,
    { resolutionFailed: false, exportNames: new Set() },
    {}
  );
  const result = await checks.checkChanges(new ChangeAllowance(RULES), 'any-change', checked);
  return result.hasResourceChanges || result.outputsUncertain;
}

async function deployAsks(names: readonly string[]): Promise<boolean> {
  const { changes, state, template } = plan(names);
  const approve = Object.assign(
    vi.fn(async () => true),
    { autoApproves: false as const }
  );
  await requireDeploymentApproval({
    options: {
      requireApproval: 'any-change',
      approveDeployment: approve,
      allowChange: new ChangeAllowance(RULES),
    },
    stackName: 'S',
    changes,
    records: state.resources,
    template,
  });
  return approve.mock.calls.length > 0;
}

/** Every non-empty subset of the row shapes. */
function subsets(): string[][] {
  const names = Object.keys(ROWS);
  const out: string[][] = [];
  for (let mask = 1; mask < 1 << names.length; mask++) {
    out.push(names.filter((_, i) => mask & (1 << i)));
  }
  return out;
}

describe('diff --recursive --fail-on any-change with --allow-change (#8589)', () => {
  it('passes a parent whose only remaining row is a nested-stack update its child node checks', async () => {
    expect(await diffFails(['nestedUpdate', 'allowedCode'], NESTED_IDS)).toBe(false);
    expect(await diffFails(['nestedParametersUpdate'], NESTED_IDS)).toBe(false);
  });

  it('keeps the row when the child is not checked (no --recursive)', async () => {
    expect(await diffFails(['nestedUpdate', 'allowedCode'], undefined)).toBe(true);
    expect(await diffFails(['nestedUpdate'], new Set(['SomeOtherRow']))).toBe(true);
  });

  it('keeps nested creates, deletes and attribute changes, which the parent itself applies', async () => {
    expect(await diffFails(['nestedCreate'], NESTED_IDS)).toBe(true);
    expect(await diffFails(['nestedDelete'], NESTED_IDS)).toBe(true);
    expect(await diffFails(['nestedAttributeUpdate'], NESTED_IDS)).toBe(true);
  });

  it('keeps a row whose recorded type is not a nested stack', async () => {
    expect(await diffFails(['typeSwap'], NESTED_IDS)).toBe(true);
    expect(await deployAsks(['typeSwap'])).toBe(true);
  });

  it('still fails when a parent Output reads the nested stack', async () => {
    const { changes, state, template } = plan(['nestedUpdate']);
    template.Outputs = { Out: { Value: { 'Fn::GetAtt': ['Inner', 'Outputs.X'] } } };
    const result = await changeChecks(
      'S',
      new Map(changes.map((c) => [c.logicalId, c])),
      state,
      template,
      (text) => text,
      { resolutionFailed: false, exportNames: new Set() },
      {}
    ).checkChanges(new ChangeAllowance(RULES), 'any-change', NESTED_IDS);
    expect(result.hasResourceChanges).toBe(false);
    expect(result.outputsUncertain).toBe(true);
  });

  it.each(subsets().map((names) => [names.join('+'), names]))(
    'agrees with the deploy approval on %s',
    async (_label, names) => {
      expect(await diffFails(names as string[], NESTED_IDS)).toBe(await deployAsks(names as string[]));
    }
  );

  it('derives the checked rows from the tree node children', async () => {
    const { changes, state, template } = plan(['nestedUpdate']);
    const checks = changeChecks(
      'S',
      new Map(changes.map((c) => [c.logicalId, c])),
      state,
      template,
      (text) => text,
      { resolutionFailed: false, exportNames: new Set() },
      {}
    );
    const child = { stackName: 'S~Inner', children: [] } as unknown as DiffTreeNode;
    const parent = {
      stackName: 'S',
      displayName: 'S',
      outputChanges: [],
      children: [child],
      checkChanges: checks.checkChanges,
    } as unknown as DiffTreeNode;
    const leaf = { ...parent, children: [] } as DiffTreeNode;
    const allowance = new ChangeAllowance(RULES);
    expect((await checkAllowedChanges([parent], allowance, 'any-change', {})).get(parent)).toMatchObject({
      hasResourceChanges: false,
    });
    expect((await checkAllowedChanges([leaf], allowance, 'any-change', {})).get(leaf)).toMatchObject({
      hasResourceChanges: true,
    });
  });
});
