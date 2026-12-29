/**
 * go-to-k/cdkd#9725: a stack output that reads what the plan moves is a change
 * whose new value only the deploy knows. Generated over every kind of move and
 * every shape an output reads it in, so a new reader cannot fall back to
 * comparing the value current state gives.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const warnings = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((message: string) => void warnings.push(message)),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: async () => {
        throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
      },
    })),
  };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({
      send: vi.fn().mockResolvedValue({
        Account: '123456789012',
        Arn: 'arn:aws:iam::123456789012:user/test',
      }),
      destroy: vi.fn(),
    })),
  };
});

import { buildDiffTree } from '../../../src/cli/commands/diff-recursive/build-tree.js';
import { diffTreeToJson } from '../../../src/cli/commands/diff-recursive/json.js';
import { renderOutputChangeLines } from '../../../src/cli/commands/diff-recursive/render.js';
import { CrossStackPreview } from '../../../src/analyzer/cross-stack-preview.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const NESTED = 'AWS::CloudFormation::Stack';
const SSM = 'AWS::SSM::Parameter';
const KNOWN_AFTER = '(known after deploy)';

const stackState = (
  stackName: string,
  resources: Record<string, ResourceState>,
  outputs: Record<string, unknown> = {},
  exportNames: string[] = []
): StackState => ({
  stackName,
  region: 'us-east-1',
  version: 16,
  lastModified: 0,
  outputs,
  exportNames,
  resources,
});

const param = (name: string, value: string): ResourceState => ({
  resourceType: SSM,
  physicalId: name,
  properties: { Name: name, Type: 'String', Value: value },
  attributes: { Type: 'String', Value: value },
});
const paramTemplate = (name: unknown, value: unknown) => ({
  Type: SSM,
  Properties: { Name: name, Type: 'String', Value: value },
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkd-9725-'));
  warnings.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface World {
  states: Record<string, StackState>;
  template: CloudFormationTemplate;
  children?: Record<string, CloudFormationTemplate>;
  recursive?: boolean;
  stackName?: string;
  crossStackPreview?: CrossStackPreview;
}

async function tree({
  states,
  template,
  children = {},
  recursive = true,
  stackName = 'S',
  crossStackPreview,
}: World) {
  const nestedTemplates: Record<string, string> = {};
  for (const [logicalId, child] of Object.entries(children)) {
    nestedTemplates[logicalId] = join(dir, `${logicalId}.json`);
    writeFileSync(nestedTemplates[logicalId], JSON.stringify(child));
  }
  const backend = {
    listStacks: async () =>
      Object.keys(states).map((stackName) => ({ stackName, region: 'us-east-1' })),
    getState: async (name: string) => (states[name] ? { state: states[name], etag: 'e' } : null),
  } as unknown as S3StateBackend;
  return buildDiffTree({
    stackName,
    displayName: stackName,
    ...(crossStackPreview && { crossStackPreview, recordCrossStackPreview: true }),
    region: 'us-east-1',
    template,
    nestedTemplates,
    recursive,
    stateBackend: backend,
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
  });
}

type Node = Awaited<ReturnType<typeof tree>>;
const text = (node: Node): string[] => {
  const lines: string[] = [];
  renderOutputChangeLines(node.outputChanges, (line) => lines.push(line));
  return lines;
};
const rowOf = (node: Node, name: string) =>
  diffTreeToJson(node).outputChanges.find((c) => c.name === name);

/** A move: what the outputs read, what that is in state, and the world in which it moves or not. */
interface Move {
  read: unknown;
  current: string;
  /** The diff has no value for it before the deploy, so the old one is withheld too. */
  unresolved?: true;
  world: (moved: boolean) => Omit<World, 'template'> & { resources: Record<string, unknown> };
}

const childState = (value: string) =>
  stackState('S~Child', { P: param('child-p', value) }, { Val: value });
const childRow: ResourceState = {
  resourceType: NESTED,
  physicalId: 'arn:cdkd-local:us-east-1:123456789012:stack/S~Child/x',
  properties: { TemplateURL: 'asset-1' },
  attributes: { 'Outputs.Val': 'v1' },
};
const childTemplate = (value: unknown): CloudFormationTemplate => ({
  Resources: { P: paramTemplate('child-p', value) } as CloudFormationTemplate['Resources'],
  Outputs: { Val: { Value: { 'Fn::GetAtt': ['P', 'Value'] } } },
});

const MOVES: Record<string, Move> = {
  'a replacement, read by Ref': {
    read: { Ref: 'P' },
    current: 'name-1',
    world: (moved) => ({
      states: { S: stackState('S', { P: param('name-1', 'v') }) },
      resources: { P: paramTemplate(moved ? 'name-2' : 'name-1', 'v') },
    }),
  },
  'an in-place update of the attribute read': {
    read: { 'Fn::GetAtt': ['P', 'Value'] },
    current: 'v1',
    world: (moved) => ({
      states: { S: stackState('S', { P: param('name-1', 'v1') }) },
      resources: { P: paramTemplate('name-1', moved ? 'v2' : 'v1') },
    }),
  },
  'a created sibling that moves the attribute read': {
    read: { 'Fn::GetAtt': ['Instance', 'PublicIp'] },
    unresolved: true,
    current: '192.0.2.1',
    world: (moved) => ({
      states: {
        S: stackState('S', {
          Instance: {
            resourceType: 'AWS::EC2::Instance',
            physicalId: 'i-1',
            properties: { ImageId: 'ami-1' },
            attributes: { PublicIp: '192.0.2.1' },
          },
        }),
      },
      resources: {
        Instance: { Type: 'AWS::EC2::Instance', Properties: { ImageId: 'ami-1' } },
        ...(moved && {
          Assoc: {
            Type: 'AWS::EC2::EIPAssociation',
            Properties: { AllocationId: 'eipalloc-1', InstanceId: { Ref: 'Instance' } },
          },
        }),
      },
    }),
  },
  'a resource created under a new logical ID': {
    read: { Ref: 'P2' },
    unresolved: true,
    current: 'name-1',
    world: (moved) => ({
      states: { S: stackState('S', { [moved ? 'P' : 'P2']: param('name-1', 'v') }) },
      resources: { P2: paramTemplate(moved ? 'name-2' : 'name-1', 'v') },
    }),
  },
  'an output of a nested stack the walk finds moved': {
    read: { 'Fn::GetAtt': ['Child', 'Outputs.Val'] },
    current: 'v1',
    world: (moved) => ({
      states: { S: stackState('S', { Child: childRow }), 'S~Child': childState('v1') },
      resources: {
        Child: {
          Type: NESTED,
          Metadata: { 'aws:asset:path': 'Child.json' },
          Properties: { TemplateURL: moved ? 'asset-2' : 'asset-1' },
        },
      },
      children: { Child: childTemplate(moved ? 'v2' : 'v1') },
    }),
  },
};

const SHAPES: Record<string, (read: unknown) => unknown> = {
  whole: (read) => read,
  joined: (read) => ({ 'Fn::Join': ['', ['pre-', read, '-post']] }),
  substituted: (read) => ({ 'Fn::Sub': ['pre-${V}-post', { V: read }] }),
};
const currentOf = (shape: string, current: string) =>
  shape === 'whole' ? current : `pre-${current}-post`;

const CASES = Object.entries(MOVES).flatMap(([move, spec]) =>
  Object.entries(SHAPES).map(([shape, build]) => ({ move, spec, shape, value: build(spec.read) }))
);

function worldOf(
  { spec, shape, value }: (typeof CASES)[number],
  moved: boolean,
  stored: boolean
): World {
  const { resources, states, children } = spec.world(moved);
  const current = currentOf(shape, spec.current);
  const base = states.S!;
  return {
    states: {
      ...states,
      S: {
        ...base,
        outputs: { Still: 'still', ...(stored && { Out: current, 'x-out': current }) },
        exportNames: stored ? ['x-out'] : [],
      },
    },
    children,
    template: {
      Resources: resources as CloudFormationTemplate['Resources'],
      Outputs: {
        Out: { Value: value, Export: { Name: 'x-out' } },
        Still: { Value: 'still' },
      },
    },
  };
}

describe('an output that reads what the plan moves (go-to-k/cdkd#9725)', () => {
  it.each(CASES)('MODIFY, $move, $shape', async (c) => {
    const node = await tree(worldOf(c, true, true));
    const current = currentOf(c.shape, c.spec.current);
    for (const name of ['Out', 'x-out']) {
      expect(rowOf(node, name)).toMatchObject({
        changeType: 'MODIFY',
        ...(c.spec.unresolved ? { oldValueRedacted: true } : { oldValue: current }),
        newValueKnownAfterDeploy: true,
        export: name === 'x-out',
      });
      expect(rowOf(node, name)).not.toHaveProperty('newValue');
    }
    expect(rowOf(node, 'Still')).toBeUndefined();
    const lines = text(node).join('\n');
    expect(lines.split(KNOWN_AFTER)).toHaveLength(3);
  });

  it.each(CASES)('ADD, $move, $shape: the value state gives is not shown', async (c) => {
    const node = await tree(worldOf(c, true, false));
    for (const name of ['Out', 'x-out']) {
      expect(rowOf(node, name)).toMatchObject({
        changeType: 'ADD',
        newValueKnownAfterDeploy: true,
        export: name === 'x-out',
      });
    }
    const current = currentOf(c.shape, c.spec.current);
    expect(JSON.stringify(diffTreeToJson(node).outputChanges)).not.toContain(current);
    expect(text(node).join('\n')).not.toContain(current);
  });

  it.each(CASES)('CONTROL, $move, $shape: nothing moves, so no row', async (c) => {
    expect((await tree(worldOf(c, false, true))).outputChanges).toEqual([]);
  });

  const omitted = () => warnings.filter((w) => w.includes('omitting the Outputs section'));

  it('a child output that reads a parameter the parent moves is listed', async () => {
    const world = (value: string, childParam: string): World => ({
      states: {
        S: stackState('S', {
          P: param('name-1', 'v1'),
          Child: {
            ...childRow,
            properties: { TemplateURL: 'asset-1', Parameters: { In: 'v1' } },
          },
        }),
        'S~Child': stackState('S~Child', { Q: param('child-q', 'q1') }, { Val: 'v1' }),
      },
      children: {
        Child: {
          Parameters: { In: { Type: 'String' } },
          Resources: { Q: paramTemplate('child-q', childParam) },
          Outputs: { Val: { Value: { Ref: 'In' } } },
        } as CloudFormationTemplate,
      },
      template: {
        Resources: {
          P: paramTemplate('name-1', value),
          Child: {
            Type: NESTED,
            Metadata: { 'aws:asset:path': 'Child.json' },
            Properties: {
              TemplateURL: 'asset-1',
              Parameters: { In: { 'Fn::GetAtt': ['P', 'Value'] } },
            },
          },
        } as CloudFormationTemplate['Resources'],
      },
    });
    // With and without a change of the child's own resources.
    for (const childParam of ['q1', 'q2']) {
      const moved = (await tree(world('v2', childParam))).children[0]!;
      expect(rowOf(moved, 'Val')).toMatchObject({
        changeType: 'MODIFY',
        oldValueRedacted: true,
        newValueKnownAfterDeploy: true,
      });
      const still = (await tree(world('v1', childParam))).children[0]!;
      expect(still.outputChanges).toEqual([]);
    }
    expect(warnings.filter((w) => w.startsWith('Outputs of stack'))).toEqual([]);
  });

  it('an import whose producer moves the export in the same run is listed', async () => {
    const run = async (producerName: string) => {
      const crossStackPreview = new CrossStackPreview();
      const importer = stackState(
        'S',
        { Own: param('own', 'o1') },
        { Out: 'name-1' }
      );
      const producer = stackState('A', { P: param('name-1', 'v') }, { X: 'name-1', 'x-a': 'name-1' }, [
        'x-a',
      ]);
      const states = { S: importer, A: producer };
      await tree({
        stackName: 'A',
        states,
        crossStackPreview,
        template: {
          Resources: { P: paramTemplate(producerName, 'v') },
          Outputs: { X: { Value: { Ref: 'P' }, Export: { Name: 'x-a' } } },
        } as unknown as CloudFormationTemplate,
      });
      return tree({
        states,
        crossStackPreview,
        template: {
          Resources: { Own: paramTemplate('own', 'o2') },
          Outputs: { Out: { Value: { 'Fn::ImportValue': 'x-a' } } },
        } as unknown as CloudFormationTemplate,
      });
    };
    expect(rowOf(await run('name-2'), 'Out')).toMatchObject({
      changeType: 'MODIFY',
      newValueKnownAfterDeploy: true,
    });
    expect((await run('name-1')).outputChanges).toEqual([]);
  });

  it('a change of only the deletion policy moves nothing', async () => {
    const world = worldOf(CASES[0]!, false, true);
    world.states.S!.resources.C = {
      resourceType: 'Custom::Thing',
      physicalId: 'c-1',
      properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f' },
      attributes: { Url: 'u1' },
    };
    world.template.Resources.C = {
      Type: 'Custom::Thing',
      DeletionPolicy: 'Retain',
      Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f' },
    } as never;
    world.template.Outputs = { Out: { Value: { 'Fn::GetAtt': ['C', 'Url'] } } };
    world.states.S!.outputs = { Out: 'u1' };
    world.states.S!.exportNames = [];
    const node = await tree(world);
    expect(node.changes.get('C')?.attributeChanges).toHaveLength(1);
    expect(node.outputChanges).toEqual([]);
  });

  it('an Fn::If reads only the arm its condition takes', async () => {
    const run = async (on: string) => {
      const world = worldOf(CASES[0]!, true, true);
      world.template.Conditions = { On: { 'Fn::Equals': [on, 'yes'] } };
      world.template.Outputs = { Out: { Value: { 'Fn::If': ['On', { Ref: 'P' }, 'fixed'] } } };
      world.states.S!.outputs = { Out: on === 'yes' ? 'name-1' : 'fixed' };
      world.states.S!.exportNames = [];
      return tree(world);
    };
    expect(rowOf(await run('yes'), 'Out')?.newValueKnownAfterDeploy).toBe(true);
    expect((await run('no')).outputChanges).toEqual([]);
  });

  it('an export row follows the output that publishes it', async () => {
    const world = worldOf(CASES[0]!, true, true);
    world.template.Conditions = { Never: { 'Fn::Equals': ['a', 'b'] } };
    world.template.Outputs = {
      Hidden: { Condition: 'Never', Value: { Ref: 'P' } },
      Fixed: { Value: 'fixed', Export: { Name: 'Hidden' } },
      Early: { Value: { Ref: 'P' }, Export: { Name: 'twice' } },
      Late: { Value: 'late', Export: { Name: 'twice' } },
    } as CloudFormationTemplate['Outputs'];
    world.states.S!.outputs = {
      Fixed: 'fixed',
      Hidden: 'fixed',
      Early: 'name-1',
      Late: 'late',
      twice: 'late',
    };
    world.states.S!.exportNames = ['Hidden', 'twice'];
    const node = await tree(world);
    expect(node.outputChanges.map((c) => c.name)).toEqual(['Early']);
  });

  it('the walk, not the first pass, decides the warning about an omitted section', async () => {
    const run = async (childValue: string) => {
      warnings.length = 0;
      const c = CASES.find((one) => one.move.includes('nested') && one.shape === 'whole')!;
      const world = worldOf(c, true, true);
      world.children = { Child: childTemplate(childValue) };
      world.template.Outputs!.Broken = { Value: { 'Fn::GetAtt': ['Gone', 'Arn'] } };
      expect((await tree(world)).outputChanges).toEqual([]);
      return omitted();
    };
    expect(await run('v1')).toEqual([]);
    expect(await run('v2')).toHaveLength(1);
  });

  it('without --recursive, an output of a changed nested stack counts as moved', async () => {
    const c = CASES.find((one) => one.move.includes('nested') && one.shape === 'whole')!;
    const flat = async (moved: boolean) =>
      tree({ ...worldOf(c, moved, true), recursive: false });
    expect(rowOf(await flat(true), 'Out')).toMatchObject({
      changeType: 'MODIFY',
      newValueKnownAfterDeploy: true,
    });
    expect((await flat(false)).outputChanges).toEqual([]);
  });

  it('with --recursive, only the outputs the nested stack moves are listed', async () => {
    const c = CASES.find((one) => one.move.includes('nested') && one.shape === 'whole')!;
    const world = worldOf(c, true, true);
    // The child changes, but not in what its output reads.
    world.children = {
      Child: {
        ...childTemplate('v1'),
        Resources: {
          P: paramTemplate('child-p', 'v1'),
          Q: paramTemplate('child-q', 'new'),
        } as CloudFormationTemplate['Resources'],
      },
    };
    const node = await tree(world);
    expect(node.changes.get('Child')?.changeType).toBe('UPDATE');
    expect(node.outputChanges).toEqual([]);
  });

  it('an edited literal beside a moved output still shows its new value', async () => {
    const c = CASES[0]!;
    const world = worldOf(c, true, true);
    world.template.Outputs!.Still = { Value: 'edited' };
    const node = await tree(world);
    expect(rowOf(node, 'Still')).toEqual(
      expect.objectContaining({ changeType: 'MODIFY', oldValue: 'still', newValue: 'edited' })
    );
    expect(rowOf(node, 'Still')).not.toHaveProperty('newValueKnownAfterDeploy');
    expect(rowOf(node, 'Out')?.newValueKnownAfterDeploy).toBe(true);
  });

  it.each(CASES.filter((c) => c.shape === 'whole'))(
    'a NoEcho value joined to a moved read stays masked, $move',
    async (c) => {
      const secret = 'Made-Up-NoEcho-9725';
      const world = worldOf(c, true, true);
      world.template.Parameters = {
        Secret: { Type: 'String', NoEcho: true, Default: secret },
      } as CloudFormationTemplate['Parameters'];
      world.template.Outputs = {
        Out: { Value: { 'Fn::Join': ['-', [c.spec.read, { Ref: 'Secret' }]] } },
      };
      world.states.S!.outputs = { Out: `${c.spec.current}-${secret}` };
      world.states.S!.exportNames = [];
      const node = await tree(world);
      expect(node.outputChanges).toHaveLength(1);
      expect(rowOf(node, 'Out')?.newValueKnownAfterDeploy).toBe(true);
      expect(JSON.stringify(node.outputChanges) + text(node).join('\n')).not.toContain(secret);
    }
  );

  it.each(CASES.filter((c) => c.shape === 'whole'))(
    'a credential attribute joined to a moved read stays masked, $move',
    async (c) => {
      const secret = 'made-up-secret-access-key-9725';
      const world = worldOf(c, true, true);
      world.states.S!.resources.K = {
        resourceType: 'AWS::IAM::AccessKey',
        physicalId: 'made-up-key-id-9725',
        properties: { UserName: 'made-up-user' },
        attributes: { Id: 'made-up-key-id-9725', SecretAccessKey: secret },
      };
      world.template.Resources.K = {
        Type: 'AWS::IAM::AccessKey',
        Properties: { UserName: 'made-up-user' },
      } as never;
      const read = { 'Fn::GetAtt': ['K', 'SecretAccessKey'] };
      world.template.Outputs = { Out: { Value: { 'Fn::Join': ['-', [c.spec.read, read]] } } };
      world.states.S!.outputs = { Out: `${c.spec.current}-${secret}` };
      world.states.S!.exportNames = [];
      const node = await tree(world);
      expect(rowOf(node, 'Out')?.newValueKnownAfterDeploy).toBe(true);
      expect(JSON.stringify(node.outputChanges) + text(node).join('\n')).not.toContain(secret);
    }
  );

  it('the old name of a renamed export does not show the withheld value either', async () => {
    const stored = 'made-up-renamed-9725';
    const c = CASES.find((one) => one.move.includes('new logical ID') && one.shape === 'whole')!;
    const world = worldOf(c, true, true);
    world.template.Outputs = { Out: { Value: c.value, Export: { Name: 'x-new' } } };
    world.states.S!.outputs = { Out: stored, 'x-old': stored, Other: 'made-up-other' };
    world.states.S!.exportNames = ['x-old'];
    const node = await tree(world);
    expect(rowOf(node, 'x-old')).toMatchObject({ changeType: 'REMOVE', oldValueRedacted: true });
    expect(rowOf(node, 'Other')).toMatchObject({ changeType: 'REMOVE', oldValue: 'made-up-other' });
    expect(JSON.stringify(diffTreeToJson(node)) + text(node).join('\n')).not.toContain(stored);
    expect(text(node).join('\n')).not.toContain('cdkd scrub');
  });

  it('a moved output that also reads another stack does not show its old value', async () => {
    const foreign = 'made-up-foreign-plaintext-9725';
    const world = worldOf(CASES[0]!, true, true);
    world.template.Outputs = {
      Out: { Value: { 'Fn::Join': ['-', [{ Ref: 'P' }, { 'Fn::ImportValue': 'x-a' }]] } },
    };
    world.states.S!.outputs = { Out: `name-1-${foreign}` };
    world.states.S!.exportNames = [];
    world.states.A = stackState('A', {}, { X: foreign, 'x-a': foreign }, ['x-a']);
    const node = await tree(world);
    expect(rowOf(node, 'Out')).toMatchObject({
      oldValueRedacted: true,
      newValueKnownAfterDeploy: true,
    });
    expect(JSON.stringify(diffTreeToJson(node)) + text(node).join('\n')).not.toContain(foreign);
  });

  it('an export named like its own output keeps the export mark', async () => {
    const c = CASES.find((one) => one.move.includes('new logical ID') && one.shape === 'whole')!;
    const world = worldOf(c, true, true);
    world.template.Outputs = { Out: { Value: c.value, Export: { Name: 'Out' } } };
    world.states.S!.outputs = { Out: 'name-1' };
    world.states.S!.exportNames = ['Out'];
    expect(diffTreeToJson(await tree(world)).outputChanges).toMatchObject([
      { name: 'Out', export: true, newValueKnownAfterDeploy: true },
    ]);
  });

  describe('an old value with no new one to judge it by is never shown', () => {
    const NEW = { Ref: 'P2' };
    const created = CASES.find(
      (one) => one.move.includes('new logical ID') && one.shape === 'whole'
    )!;
    const KEY = 'AWS::IAM::AccessKey';
    const holder = (type: string, attribute: string): ResourceState => ({
      resourceType: type,
      physicalId: 'made-up-holder',
      properties: { UserName: 'made-up-user' },
      attributes: { [attribute]: '***' },
      noEchoAttributeNames: [attribute],
    });
    const SECRETS: Record<
      string,
      { stored: string; value: unknown; old?: ResourceState; type?: string }
    > = {
      'a rotated NoEcho parameter': {
        stored: 'made-up-previous-9725',
        value: { 'Fn::Join': ['-', [NEW, { Ref: 'Secret' }]] },
      },
      'a short NoEcho parameter': {
        stored: 'q7',
        value: { 'Fn::Sub': '${P2}${Secret}' },
      },
      'a credential of a recreated resource': {
        stored: 'made-up-key-9725',
        value: { 'Fn::GetAtt': ['K2', 'SecretAccessKey'] },
        old: holder(KEY, 'SecretAccessKey'),
        type: KEY,
      },
      'a NoEcho attribute of a recreated custom resource': {
        stored: 'made-up-token-9725',
        value: { 'Fn::GetAtt': ['K2', 'Token'] },
        old: holder('Custom::Thing', 'Token'),
        type: 'Custom::Thing',
      },
      'plaintext an older cdkd wrote': { stored: 'made-up-legacy-9725', value: NEW },
    };
    it.each(Object.entries(SECRETS))('%s', async (_name, { stored, value, old, type }) => {
      const world = worldOf(created, true, true);
      world.template.Parameters = {
        Secret: { Type: 'String', NoEcho: true, Default: 'q7' },
      } as CloudFormationTemplate['Parameters'];
      if (old) world.states.S!.resources.K = old;
      if (type) {
        world.template.Resources.K2 = {
          Type: type,
          Properties: { UserName: 'made-up-user' },
        } as never;
      }
      world.template.Outputs = { Out: { Value: value, Export: { Name: 'x-out' } } };
      world.states.S!.outputs = { Out: `<${stored}>`, 'x-out': `<${stored}>` };
      const node = await tree(world);
      expect(rowOf(node, 'Out')).toMatchObject({ changeType: 'MODIFY', oldValueRedacted: true });
      expect(rowOf(node, 'x-out')).toMatchObject({ changeType: 'MODIFY', oldValueRedacted: true });
      const printed = JSON.stringify(diffTreeToJson(node)) + text(node).join('\n');
      expect(printed).not.toContain(`<${stored}>`);
      expect(text(node).join('\n')).toContain('cannot tell whether it holds a secret');
    });
  });

  it('a deletion policy changed together with a property still moves the output', async () => {
    const c = CASES.find((one) => one.move.includes('in-place') && one.shape === 'whole')!;
    const world = worldOf(c, true, true);
    Object.assign(world.template.Resources.P!, { DeletionPolicy: 'Retain' });
    expect(rowOf(await tree(world), 'Out')?.newValueKnownAfterDeploy).toBe(true);
  });

  it('a failure the deploy does not explain omits the section beside a pending output', async () => {
    const missing = { 'Fn::ImportValue': 'no-such-export' };
    const c = CASES.find((one) => one.move.includes('new logical ID') && one.shape === 'whole')!;
    const broken: Record<string, unknown>[] = [
      { Value: missing },
      { Value: 'x', Export: { Name: missing } },
    ];
    for (const output of broken) {
      warnings.length = 0;
      const world = worldOf(c, true, true);
      world.template.Outputs!.Broken = output as never;
      expect((await tree(world)).outputChanges).toEqual([]);
      expect(omitted()).toHaveLength(1);
    }
  });

  it('an output the walk finds unmoved, yet unresolved, omits the section', async () => {
    const c = CASES.find((one) => one.move.includes('nested') && one.shape === 'whole')!;
    const world = worldOf(c, true, true);
    world.children = { Child: childTemplate('v1') };
    world.template.Outputs!.Gone = { Value: { 'Fn::GetAtt': ['Child', 'Outputs.Gone'] } };
    expect((await tree(world)).outputChanges).toEqual([]);
  });

  it('beside an output that cannot resolve, the warning counts the moved one', async () => {
    const world = worldOf(CASES[0]!, true, true);
    world.template.Outputs!.Broken = { Value: { 'Fn::GetAtt': ['Gone', 'Arn'] } };
    expect((await tree(world)).outputChanges).toEqual([]);
    expect(omitted()).toHaveLength(1);
  });
});
