import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

import { buildDiffTree, countBlocking } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState, StackOrphanRecord } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const STACK = 'S';
const REGION = 'us-east-1';

function entry(properties: unknown): ResourceState {
  return {
    physicalId: 'q',
    resourceType: 'AWS::SQS::Queue',
    properties: properties as Record<string, unknown>,
  };
}

function record(extra: Partial<StackState> = {}): StackState {
  return {
    stackName: STACK,
    region: REGION,
    version: 10,
    resources: { Q: entry({ QueueName: 'q' }) },
    outputs: {},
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
  extra: {
    tpl?: CloudFormationTemplate;
    children?: Record<string, StackState>;
    recursive?: boolean;
    nestedTemplates?: Record<string, string>;
    ancestorTemplatePaths?: ReadonlySet<string>;
    stackName?: string;
    previewOrphanAdoption?: Parameters<typeof buildDiffTree>[0]['previewOrphanAdoption'];
  } = {}
) {
  const stackName = extra.stackName ?? STACK;
  return buildDiffTree({
    stackName,
    displayName: stackName,
    region: REGION,
    template: extra.tpl ?? { Resources: { Q: { Type: 'AWS::SQS::Queue' } } },
    nestedTemplates: extra.nestedTemplates ?? {},
    recursive: extra.recursive ?? false,
    stateBackend: backendHolding({ [stackName]: state, ...(extra.children ?? {}) }),
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
    ...(extra.ancestorTemplatePaths && { ancestorTemplatePaths: extra.ancestorTemplatePaths }),
    ...(extra.previewOrphanAdoption && { previewOrphanAdoption: extra.previewOrphanAdoption }),
  });
}

describe('cdkd diff reports a deploy refusal it repaired (issue go-to-k/cdkd#3335)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  for (const [label, properties] of [
    ['no Properties key', undefined],
    ['an empty Properties', {}],
  ] as const) {
    it(`blocks over an unreadable 'properties' map when the template declares ${label}`, async () => {
      const tpl: CloudFormationTemplate = {
        Resources: {
          Q: { Type: 'AWS::SQS::Queue', ...(properties && { Properties: properties }) },
        },
      };
      // Keep `recursive: true`: it catches a gate keyed on walk mode instead of the ancestor
      // chain.
      const node = await diff(record({ resources: { Q: entry('abcdef') } }), {
        tpl,
        recursive: true,
      });

      expect(node.changes.get('Q')?.changeType).toBe('NO_CHANGE');
      expect(node.unreadable).toEqual([]);
      expect(node.blocking).toHaveLength(1);
      expect(node.blocking[0]).toContain("'properties' map that cannot be read");
      expect(node.blocking[0]).toContain("'cdkd deploy' refuses the record");
      expect(countBlocking(node)).toBe(1);
    });
  }

  it('COUNTS the torn records in its reason, and still reports one reason', async () => {
    const node = await diff(
      record({
        resources: { A: entry('abcdef'), B: entry(['x']), C: entry(5) },
      }),
      { tpl: { Resources: { A: { Type: 'AWS::SQS::Queue' } } } }
    );
    expect(node.blocking).toHaveLength(1);
    expect(node.blocking[0]).toContain('3 resource record(s)');
    expect(countBlocking(node)).toBe(1);
  });

  it('blocks over a declared-properties record too, where the row is an UPDATE', async () => {
    const tpl: CloudFormationTemplate = {
      Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
    };
    const node = await diff(record({ resources: { Q: entry('abcdef') } }), { tpl });
    expect(node.changes.get('Q')?.changeType).toBe('UPDATE');
    expect(countBlocking(node)).toBe(1);
  });

  it("blocks over an unreadable 'outputs' bag with no declared Outputs", async () => {
    // `entry({})` keeps the row NO_CHANGE; the default record would make it an UPDATE.
    const node = await diff(
      record({ resources: { Q: entry({}) }, outputs: 'abcdef' as unknown as StackState['outputs'] })
    );
    expect(node.changes.get('Q')?.changeType, 'the node must have no delta of its own').toBe(
      'NO_CHANGE'
    );
    expect(node.outputChanges).toEqual([]);
    expect(node.unreadable).toEqual([]);
    expect(node.blocking).toHaveLength(1);
    expect(node.blocking[0]).toContain("The 'outputs' bag cannot be read");
    expect(countBlocking(node)).toBe(1);
  });

  it('counts BOTH containers on one record, once each', async () => {
    const node = await diff(
      record({
        resources: { Q: entry('abcdef') },
        outputs: 'abcdef' as unknown as StackState['outputs'],
      })
    );
    expect(node.blocking).toHaveLength(2);
    expect(countBlocking(node)).toBe(2);
  });

  it('still blocks on the ROOT when the ancestor set is non-empty', async () => {
    // A non-empty ancestor set on a root: the root/child gate must rely on isNestedChild, not the
    // set size.
    const node = await diff(record({ resources: { Q: entry('abcdef') } }), {
      ancestorTemplatePaths: new Set(['/somewhere/else.template.json']),
    });
    expect(node.blocking).toHaveLength(1);
    expect(node.blocking[0]).toContain("'properties' map that cannot be read");
    expect(countBlocking(node)).toBe(1);
  });

  it("blocks over an unreadable 'resources' BAG too, and KEEPS its unreadable entry", async () => {
    const node = await diff({
      ...record(),
      resources: 'abcdef' as unknown as StackState['resources'],
    });
    expect(node.unreadableContainers).toEqual(['resources']);
    expect(node.unreadable).toEqual([]);
    expect(node.blocking).toHaveLength(1);
    expect(node.blocking[0]).toContain("The 'resources' map cannot be read");
    expect(countBlocking(node)).toBe(1);
  });

  it('says nothing when the stack has NO state record at all', async () => {
    const node = await buildDiffTree({
      stackName: STACK,
      displayName: STACK,
      region: REGION,
      template: { Resources: { Q: { Type: 'AWS::SQS::Queue' } } },
      nestedTemplates: {},
      recursive: false,
      stateBackend: backendHolding({}),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });
    expect(node.changes.get('Q')?.changeType, 'a first deploy CREATEs the row').toBe('CREATE');
    expect(node.blocking).toEqual([]);
    expect(countBlocking(node)).toBe(0);
  });

  it("still blocks on a ROOT whose own name contains '~'", async () => {
    const name = 'A~B';
    const node = await diff(
      { ...record({ resources: { Q: entry('abcdef') } }), stackName: name },
      { stackName: name }
    );
    expect(node.blocking).toHaveLength(1);
    expect(node.blocking[0]).toContain("'properties' map that cannot be read");
    expect(countBlocking(node)).toBe(1);
  });

  it('counts the LOADED and the ADOPTED torn map separately, though the reasons read alike', async () => {
    const state = record({
      resources: { Q: entry('abcdef') },
      orphans: [{ logicalId: 'Adopted', state: entry('abcdef') }] as unknown as StackOrphanRecord[],
    });
    const node = await diff(state, {
      tpl: {
        Resources: { Q: { Type: 'AWS::SQS::Queue' }, Adopted: { Type: 'AWS::SQS::Queue' } },
      },
      previewOrphanAdoption: async () => ({
        adopted: { Adopted: entry('abcdef') },
        refusals: [],
      }),
    });
    const properties = node.blocking.filter((r) =>
      r.includes("'properties' map that cannot be read")
    );
    expect(properties).toHaveLength(2);
    expect(properties[0], 'the two reasons must be identical for this to pin dedup').toBe(
      properties[1]
    );
    expect(countBlocking(node)).toBe(2);
  });

  it('counts a torn map on an ADOPTED rollback-orphan record', async () => {
    const state = record({
      orphans: [{ logicalId: 'Adopted', state: entry('abcdef') }] as unknown as StackOrphanRecord[],
    });
    const node = await diff(state, {
      tpl: {
        Resources: { Q: { Type: 'AWS::SQS::Queue' }, Adopted: { Type: 'AWS::SQS::Queue' } },
      },
      previewOrphanAdoption: async () => ({
        adopted: { Adopted: entry('abcdef') },
        refusals: [],
      }),
    });
    expect(node.adoptedOrphans).toEqual(['Adopted']);
    expect(node.blocking.some((r) => r.includes("'properties' map that cannot be read"))).toBe(
      true
    );
    expect(countBlocking(node)).toBe(1);
  });

  it('says nothing for a healthy record, or one whose map and bag are a genuine {}', async () => {
    for (const [label, state] of [
      ['healthy', record()],
      ['genuinely empty', record({ resources: { Q: entry({}) }, outputs: {} })],
    ] as const) {
      const node = await diff(state);
      expect(node.blocking, label).toEqual([]);
      expect(countBlocking(node), label).toBe(0);
    }
  });

  it('keeps a REFUSED adoption on the ROOT, which this PR must not have displaced', async () => {
    const state = record({
      orphans: [
        { logicalId: 'Adopted', state: entry({ QueueName: 'q' }) },
      ] as unknown as StackOrphanRecord[],
    });
    const node = await diff(state, {
      previewOrphanAdoption: async () => ({
        adopted: {},
        refusals: ['a physical id another stack owns'],
      }),
    });
    expect(node.blocking).toEqual(['a physical id another stack owns']);
    expect(countBlocking(node)).toBe(1);
  });

  it('says nothing over an adoption whose records are HEALTHY', async () => {
    const state = record({
      orphans: [
        { logicalId: 'Adopted', state: entry({ QueueName: 'q' }) },
      ] as unknown as StackOrphanRecord[],
    });
    const node = await diff(state, {
      tpl: {
        Resources: { Q: { Type: 'AWS::SQS::Queue' }, Adopted: { Type: 'AWS::SQS::Queue' } },
      },
      previewOrphanAdoption: async () => ({
        adopted: { Adopted: entry({ QueueName: 'q' }) },
        refusals: [],
      }),
    });
    expect(node.adoptedOrphans).toEqual(['Adopted']);
    expect(node.blocking).toEqual([]);
    expect(countBlocking(node)).toBe(0);
  });

  describe('a nested child adds NO reason, however its own record is damaged', () => {
    // The child must be template-declared: state-only children go through buildDeletedSubtree,
    // which hard-codes `blocking: []`.
    let dir: string;
    let childPath: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'cdkd-3335-'));
      childPath = join(dir, 'child.template.json');
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    function parentState(): StackState {
      return {
        ...record(),
        resources: {
          Child: { physicalId: 'c', resourceType: 'AWS::CloudFormation::Stack', properties: {} },
        },
      };
    }

    const parentTpl: CloudFormationTemplate = {
      Resources: { Child: { Type: 'AWS::CloudFormation::Stack', Properties: {} } },
    };

    it('under a NO_CHANGE parent row, for a torn map in the child record', async () => {
      writeFileSync(childPath, JSON.stringify({ Resources: { Q: { Type: 'AWS::SQS::Queue' } } }));
      const child: StackState = {
        ...record({ resources: { Q: entry('abcdef') } }),
        stackName: `${STACK}~Child`,
      };
      const node = await diff(parentState(), {
        recursive: true,
        tpl: parentTpl,
        nestedTemplates: { Child: childPath },
        children: { [`${STACK}~Child`]: child },
      });

      expect(node.changes.get('Child')?.changeType).toBe('NO_CHANGE');
      const kid = node.children.find((c) => c.stackName === `${STACK}~Child`);
      expect(kid, 'the nested child node is missing').toBeDefined();
      expect(kid!.blocking).toEqual([]);
      expect(countBlocking(node)).toBe(0);
    });

    it('for a torn map on the child\'s own ADOPTED orphan record', async () => {
      writeFileSync(
        childPath,
        JSON.stringify({
          Resources: { Q: { Type: 'AWS::SQS::Queue' }, Adopted: { Type: 'AWS::SQS::Queue' } },
        })
      );
      const child: StackState = {
        ...record({
          orphans: [
            { logicalId: 'Adopted', state: entry('abcdef') },
          ] as unknown as StackOrphanRecord[],
        }),
        stackName: `${STACK}~Child`,
      };
      const node = await diff(parentState(), {
        recursive: true,
        tpl: parentTpl,
        nestedTemplates: { Child: childPath },
        children: { [`${STACK}~Child`]: child },
        previewOrphanAdoption: async () => ({
          adopted: { Adopted: entry('abcdef') },
          refusals: [],
        }),
      });

      const kid = node.children.find((c) => c.stackName === `${STACK}~Child`);
      expect(kid, 'the nested child node is missing').toBeDefined();
      expect(kid!.adoptedOrphans).toEqual(['Adopted']);
      expect(kid!.blocking).toEqual([]);
      expect(countBlocking(node)).toBe(0);
    });

    it("under a NO_CHANGE parent row, for a torn 'outputs' bag in the child record", async () => {
      writeFileSync(childPath, JSON.stringify({ Resources: { Q: { Type: 'AWS::SQS::Queue' } } }));
      const child: StackState = {
        ...record({ outputs: 'abcdef' as unknown as StackState['outputs'] }),
        stackName: `${STACK}~Child`,
      };
      const node = await diff(parentState(), {
        recursive: true,
        tpl: parentTpl,
        nestedTemplates: { Child: childPath },
        children: { [`${STACK}~Child`]: child },
      });

      const kid = node.children.find((c) => c.stackName === `${STACK}~Child`);
      expect(kid, 'the nested child node is missing').toBeDefined();
      expect(kid!.blocking).toEqual([]);
      expect(countBlocking(node)).toBe(0);
    });

    it('at DEPTH TWO as well, so the rule is "every non-root node"', async () => {
      const grandchildPath = join(dir, 'grandchild.template.json');
      writeFileSync(
        grandchildPath,
        JSON.stringify({ Resources: { Q: { Type: 'AWS::SQS::Queue' } } })
      );
      // The grandchild is reached through the child's `aws:asset:path`: `nestedTemplates` indexes
      // only the root's children.
      writeFileSync(
        childPath,
        JSON.stringify({
          Resources: {
            G: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: {},
              Metadata: { 'aws:asset:path': 'grandchild.template.json' },
            },
          },
        })
      );
      const child: StackState = {
        ...record(),
        stackName: `${STACK}~Child`,
        resources: {
          G: { physicalId: 'g', resourceType: 'AWS::CloudFormation::Stack', properties: {} },
        },
      };
      const grandchild: StackState = {
        ...record({ resources: { Q: entry('abcdef') } }),
        stackName: `${STACK}~Child~G`,
      };
      const node = await diff(parentState(), {
        recursive: true,
        tpl: parentTpl,
        nestedTemplates: { Child: childPath },
        children: {
          [`${STACK}~Child`]: child,
          [`${STACK}~Child~G`]: grandchild,
        },
      });

      const kid = node.children.find((c) => c.stackName === `${STACK}~Child`);
      expect(kid, 'the nested child node is missing').toBeDefined();
      const grandkid = kid!.children.find((c) => c.stackName === `${STACK}~Child~G`);
      expect(grandkid, 'the grandchild node is missing — the case pins nothing').toBeDefined();
      expect(grandkid!.blocking).toEqual([]);
      expect(countBlocking(node)).toBe(0);
    });

    it('under an ATTRIBUTE-ONLY UPDATE parent row, the other shape the deploy skips', async () => {
      writeFileSync(childPath, JSON.stringify({ Resources: { Q: { Type: 'AWS::SQS::Queue' } } }));
      const parent: StackState = {
        ...record(),
        resources: {
          Child: {
            physicalId: 'c',
            resourceType: 'AWS::CloudFormation::Stack',
            properties: {},
            deletionPolicy: 'Delete',
          },
        },
      };
      const child: StackState = {
        ...record({ resources: { Q: entry('abcdef') } }),
        stackName: `${STACK}~Child`,
      };
      const node = await diff(parent, {
        recursive: true,
        tpl: {
          Resources: {
            Child: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: {},
              DeletionPolicy: 'Retain',
            },
          },
        },
        nestedTemplates: { Child: childPath },
        children: { [`${STACK}~Child`]: child },
      });

      const row = node.changes.get('Child');
      expect(row?.changeType).toBe('UPDATE');
      // No `?? []` fallback: it would let a missing `propertyChanges` key pass.
      expect(
        row!.propertyChanges,
        'a property moved — this is not the attribute-only shape'
      ).toEqual([]);
      expect(row?.attributeChanges).toEqual([
        { attribute: 'DeletionPolicy', oldValue: 'Delete', newValue: 'Retain' },
      ]);
      const kid = node.children.find((c) => c.stackName === `${STACK}~Child`);
      expect(kid, 'the nested child node is missing').toBeDefined();
      expect(kid!.blocking).toEqual([]);
      expect(countBlocking(node)).toBe(0);
    });

    it('and under a CREATE parent row, which the deploy certainly DOES reach', async () => {
      // Use CREATE: non-empty `Properties` on the stack row reaches IMDS via the region provider
      // and trips the AWS fence.
      writeFileSync(childPath, JSON.stringify({ Resources: { Q: { Type: 'AWS::SQS::Queue' } } }));
      const child: StackState = {
        ...record({ resources: { Q: entry('abcdef') } }),
        stackName: `${STACK}~Child`,
      };
      const node = await diff(record({ resources: {} }), {
        recursive: true,
        tpl: parentTpl,
        nestedTemplates: { Child: childPath },
        children: { [`${STACK}~Child`]: child },
      });

      expect(node.changes.get('Child')?.changeType).toBe('CREATE');
      const kid = node.children.find((c) => c.stackName === `${STACK}~Child`);
      expect(kid, 'the nested child node is missing').toBeDefined();
      expect(kid!.blocking).toEqual([]);
      expect(countBlocking(node)).toBe(0);
    });

    it('and for a DELETED child, which the deploy removes without diffing it', async () => {
      const parent: StackState = {
        ...record(),
        resources: {
          Child: { physicalId: 'c', resourceType: 'AWS::CloudFormation::Stack', properties: {} },
        },
      };
      const child: StackState = {
        ...record({ resources: { Q: entry('abcdef') } }),
        stackName: `${STACK}~Child`,
      };
      const node = await diff(parent, {
        recursive: true,
        tpl: { Resources: {} },
        children: { [`${STACK}~Child`]: child },
      });

      const kid = node.children.find((c) => c.stackName === `${STACK}~Child`);
      expect(kid, 'the deleted child node is missing').toBeDefined();
      expect(kid!.blocking).toEqual([]);
      expect(countBlocking(node)).toBe(0);
    });

    it('but a REFUSED adoption on the child still blocks, which is not this scope', async () => {
      writeFileSync(childPath, JSON.stringify({ Resources: { Q: { Type: 'AWS::SQS::Queue' } } }));
      // A healthy orphan record is needed: the adoption preview runs only when `orphans` is
      // non-empty.
      const child: StackState = {
        ...record({
          orphans: [
            { logicalId: 'Adopted', state: entry({ QueueName: 'q' }) },
          ] as unknown as StackOrphanRecord[],
        }),
        stackName: `${STACK}~Child`,
      };
      const node = await diff(parentState(), {
        recursive: true,
        tpl: parentTpl,
        nestedTemplates: { Child: childPath },
        children: { [`${STACK}~Child`]: child },
        previewOrphanAdoption: async (state) => ({
          adopted: {},
          refusals: state.stackName === `${STACK}~Child` ? ['a physical id another stack owns'] : [],
        }),
      });

      const kid = node.children.find((c) => c.stackName === `${STACK}~Child`);
      expect(kid!.blocking).toEqual(['a physical id another stack owns']);
      expect(countBlocking(node)).toBe(1);
    });
  });
});
