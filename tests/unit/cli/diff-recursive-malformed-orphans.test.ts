import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// Inert client: the create-only DescribeType prefetch reads the process-global AWS client factory.
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('../deployment/_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

import { getLogger } from '../../../src/utils/logger.js';
import { buildDiffTree, diffTreeToJson, renderDiffTree } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { UNREADABLE_ORPHANS_CONTAINER_ROW } from '../../../src/state/malformed-resources-bag.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const STACK = 'DiffStack';
const REGION = 'us-east-1';

const template: CloudFormationTemplate = {
  Resources: { Keep: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
};

function record(orphans: unknown): StackState {
  return {
    stackName: STACK,
    region: REGION,
    version: 10,
    resources: {
      Keep: { physicalId: 'p', resourceType: 'AWS::SSM::Parameter', properties: { Value: 'x' } },
    },
    outputs: {},
    orphans: orphans as StackState['orphans'],
    lastModified: 0,
  };
}

async function diff(state: StackState, previewOrphanAdoption?: () => never) {
  return buildDiffTree({
    stackName: STACK,
    displayName: STACK,
    region: REGION,
    template,
    nestedTemplates: {},
    recursive: false,
    stateBackend: {
      getState: async (name: string) => (name === STACK ? { state, etag: 'fake' } : null),
    } as unknown as S3StateBackend,
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
    ...(previewOrphanAdoption && {
      previewOrphanAdoption:
        previewOrphanAdoption as unknown as Parameters<typeof buildDiffTree>[0]['previewOrphanAdoption'],
    }),
  });
}

function warnings(): string {
  return (getLogger().warn as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .map((args) => String(args[0]))
    .join('\n');
}

describe('cdkd diff over an unreadable orphans container (go-to-k/cdkd#3379)', () => {
  beforeEach(() => vi.clearAllMocks());

  const MALFORMED: Array<[string, unknown]> = [
    ['a string container', 'abc'],
    ['a number container', 5],
    ['a plain object container', {}],
    ['an object carrying length', { length: 1 }],
    ['a null container', null],
  ];

  for (const [label, orphans] of MALFORMED) {
    it(`reports ${label} and still diffs the stack`, async () => {
      const node = await diff(record(orphans));
      expect(node.unreadableContainers).toEqual(['orphans']);
      expect(warnings()).toContain("'orphans'");
      expect(node.stackName).toBe(STACK);
    });
  }

  it('repairs BEFORE the adoption preview, so a string container never reaches it', async () => {
    const node = await diff(record('abc'), () => {
      throw new Error('previewOrphanAdoption was reached with an unreadable container');
    });
    expect(node.unreadableContainers).toEqual(['orphans']);
  });

  it('carries the container in its own field, never as a logical id', async () => {
    const node = await diff(record(5));
    expect(node.unreadableContainers).toEqual(['orphans']);
    expect(node.unreadable).toEqual([]);
    expect(node.unreadableOrphans).toEqual([]);
  });

  it('renders the stand-in row verbatim and withholds the logical-id sentence', async () => {
    const node = await diff(record('abc'));
    expect(diffTreeToJson(node).unreadableContainers).toEqual(['orphans']);
    expect(diffTreeToJson(node).unreadable).toEqual([]);
    const lines: string[] = [];
    renderDiffTree(node, true, (m) => lines.push(m));
    const text = lines.join('\n');
    expect(text).toContain(`1 state record row(s) could not be read: ${UNREADABLE_ORPHANS_CONTAINER_ROW}.`);
    expect(text).not.toContain('shown above as a create');
  });

  it('keeps the logical-id sentence when a REAL id joins the container row', async () => {
    const state = record('abc');
    (state.resources as Record<string, unknown>)['Torn'] = null;
    const node = await diff(state);
    expect(node.unreadableContainers).toEqual(['orphans']);
    expect(node.unreadable).toEqual(['Torn']);
    const lines: string[] = [];
    renderDiffTree(node, true, (m) => lines.push(m));
    expect(lines.join('\n')).toContain('shown above as a create');
  });

  it('CONTROL: a readable or absent container yields no row and no warning', async () => {
    for (const orphans of [[], undefined]) {
      vi.clearAllMocks();
      const node = await diff(record(orphans));
      expect(node.unreadableContainers).toEqual([]);
      expect(warnings()).not.toContain("'orphans'");
    }
  });
});

/** The orphan row pass runs only when `previewOrphanAdoption` is given. */
async function diffWithPreview(state: StackState, seen: unknown[] = []) {
  return buildDiffTree({
    stackName: STACK,
    displayName: STACK,
    region: REGION,
    template,
    nestedTemplates: {},
    recursive: false,
    isNestedChild: false,
    stateBackend: {
      getState: async (name: string) => (name === STACK ? { state, etag: 'fake' } : null),
    } as unknown as S3StateBackend,
    diffCalculator: new DiffCalculator(),
    previewOrphanAdoption: (async (previewed: StackState) => {
      seen.push(...(previewed.orphans ?? []));
      return { adopted: {}, refusals: [] };
    }) as unknown as Parameters<typeof buildDiffTree>[0]['previewOrphanAdoption'],
  });
}

describe('cdkd diff drops an unusable orphan ROW rather than refusing (go-to-k/cdkd#3500)', () => {
  beforeEach(() => vi.clearAllMocks());

  const healthy = {
    logicalId: 'Keep',
    orphanedAt: 1,
    state: { physicalId: 'live-keep', resourceType: 'AWS::SQS::Queue', properties: {} },
  };

  it('drops the row the OLD local filter admitted: healthy `state`, non-string id', async () => {
    // Assert `seen`: the warning and `unreadable` row come from unpreviewableOrphanRecords,
    // independently of the filter.
    const seen: unknown[] = [];
    const node = await diffWithPreview(
      record([healthy, { logicalId: 5, orphanedAt: 1, state: healthy.state }] as unknown),
      seen
    );
    expect(seen, 'the row reached the adoption preview').toEqual([healthy]);
    expect(node.unreadableOrphans, 'the row was not named').toHaveLength(1);
    expect(warnings()).toContain('rollback-orphan record');
    expect(warnings(), "diff's warning names a cause it does not act on").not.toContain(
      "'properties' or 'attributes' map that is not an object"
    );
    expect(warnings()).toContain('not previewed for adoption');
    expect(warnings(), "diff's warning states scrub's consequence").not.toContain(
      'excluded from the secret scan'
    );
    expect(node.unreadableOrphans[0]).toBeNull();
    expect(node.unreadable).toEqual([]);
    expect(node.stackName).toBe(STACK);
  });

  it('KEEPS a row whose `properties` map is torn, because the repair below names it', async () => {
    const torn = {
      logicalId: 'Torn',
      orphanedAt: 1,
      state: { physicalId: 'live-torn', resourceType: 'AWS::SQS::Queue', properties: 'abcdef' },
    };
    const seen: unknown[] = [];
    // The callback must adopt the record: the `properties` repair under test runs only on adopted
    // records.
    const node = await buildDiffTree({
      stackName: STACK,
      displayName: STACK,
      region: REGION,
      template,
      nestedTemplates: {},
      recursive: false,
      isNestedChild: false,
      stateBackend: {
        getState: async (name: string) =>
          name === STACK ? { state: record([healthy, torn] as unknown), etag: 'fake' } : null,
      } as unknown as S3StateBackend,
      diffCalculator: new DiffCalculator(),
      previewOrphanAdoption: (async (previewed: StackState) => {
        seen.push(...(previewed.orphans ?? []));
        return { adopted: { Torn: torn.state as never }, refusals: [] };
      }) as unknown as Parameters<typeof buildDiffTree>[0]['previewOrphanAdoption'],
    });
    expect(seen, 'the torn-properties row was dropped instead of previewed').toEqual([
      healthy,
      torn,
    ]);
    expect(node.unreadableOrphans, 'it was named as unpreviewable, which it is not').toEqual([]);
    // Match inside the repair wording: a bare 'Torn' is also satisfied by the orphan-row warning.
    const propertiesRepair = warnings()
      .split('\n')
      .filter((line) => line.includes('Continuing with those maps EMPTY'))
      .join('\n');
    expect(
      propertiesRepair,
      'the second `properties` pass never ran over the adopted record'
    ).toContain('Torn');
  });

  it('survives a list too long to SPREAD into `push`, naming every row', async () => {
    // 200_000 exceeds the engine's argument limit, so a `push(...ids)` spread would throw
    // RangeError.
    const many = Array.from({ length: 200_000 }, (_, i) => ({ logicalId: i, orphanedAt: 1 }));
    const node = await diffWithPreview(record(many as unknown));
    expect(node.unreadableOrphans).toHaveLength(200_000);
    expect(warnings()).toContain('200000 ');
    expect(warnings()).toContain('and 199995 more');
    expect(
      warnings().length,
      'the warning grew with the row count, so it names rows instead of capping'
    ).toBeLessThan(2000);
  }, 60_000);

  for (const [label, tornState] of [
    [
      'a torn `attributes` map',
      { physicalId: 'live', resourceType: 'AWS::SQS::Queue', properties: {}, attributes: 5 },
    ],
    [
      'a torn `properties` map on a row the preview does NOT adopt',
      { physicalId: 'live', resourceType: 'AWS::SQS::Queue', properties: 'abcdef' },
    ],
  ] as const) {
    it(`PREDICTS the deploy refusal for ${label}`, async () => {
      const torn = { logicalId: 'Torn', orphanedAt: 1, state: tornState };
      const seen: unknown[] = [];
      const node = await diffWithPreview(record([healthy, torn] as unknown), seen);
      expect(seen, 'the row was dropped instead of previewed').toHaveLength(2);
      expect(node.unreadableOrphans, 'the kept row was named as unpreviewable').toEqual([]);
      const reason = node.blocking.find((r) => r.includes('carry a')) ?? '';
      expect(reason, `no deploy-refusal reason for ${label}: ${JSON.stringify(node.blocking)}`).toContain(
        "'properties' or 'attributes' map that cannot be read"
      );
      expect(reason).toContain('Torn');
      expect(reason).toContain('1 rollback-orphan record(s)');
    });
  }

  it('the deploy-refusal prediction is TOP-LEVEL only, like every other blocking reason', async () => {
    const torn = {
      logicalId: 'Torn',
      orphanedAt: 1,
      state: { physicalId: 'live', resourceType: 'AWS::SQS::Queue', properties: 'abcdef' },
    };
    const child = await buildDiffTree({
      stackName: STACK,
      displayName: STACK,
      region: REGION,
      template,
      nestedTemplates: {},
      recursive: false,
      isNestedChild: true,
      stateBackend: {
        getState: async (name: string) =>
          name === STACK ? { state: record([torn] as unknown), etag: 'fake' } : null,
      } as unknown as S3StateBackend,
      diffCalculator: new DiffCalculator(),
      previewOrphanAdoption: (async () => ({ adopted: {}, refusals: [] })) as unknown as Parameters<
        typeof buildDiffTree
      >[0]['previewOrphanAdoption'],
    });
    expect(
      child.blocking.join('\n'),
      'a nested child raises the deploy-refusal reason, so exit 3 fires for a row the deploy skips'
    ).not.toContain("'properties' or 'attributes' map that cannot be read");
    expect(
      warnings(),
      'a nested child says NOTHING about a row its own deploy will refuse'
    ).toContain("whose 'properties' or 'attributes' map is not an object");
    expect(warnings(), 'the warning does not name the row').toContain('Torn');
  });

  it('WARNS at the top level too, beside the reason', async () => {
    const torn = {
      logicalId: 'Torn',
      orphanedAt: 1,
      state: { physicalId: 'live', resourceType: 'AWS::SQS::Queue', properties: 'abcdef' },
    };
    const node = await diffWithPreview(record([torn] as unknown));
    expect(warnings()).toContain("whose 'properties' or 'attributes' map is not an object");
    expect(node.blocking.join('\n')).toContain(
      "'properties' or 'attributes' map that cannot be read"
    );
  });

  it('never refuses: the container is a list, so only the row is dropped', async () => {
    const node = await diffWithPreview(record([{ logicalId: 'Gone', orphanedAt: 1 }] as unknown));
    expect(node.unreadableContainers).toEqual([]);
    expect(node.unreadableOrphans).toEqual(['Gone']);
  });

  it('the usable rows still reach the adoption preview', async () => {
    const seen: unknown[] = [];
    const node = await buildDiffTree({
      stackName: STACK,
      displayName: STACK,
      region: REGION,
      template,
      nestedTemplates: {},
      recursive: false,
      isNestedChild: false,
      stateBackend: {
        getState: async (name: string) =>
          name === STACK
            ? { state: record([healthy, 5, { logicalId: 'Gone', orphanedAt: 1 }] as unknown), etag: 'fake' }
            : null,
      } as unknown as S3StateBackend,
      diffCalculator: new DiffCalculator(),
      previewOrphanAdoption: (async (state: StackState) => {
        seen.push(...(state.orphans ?? []));
        return { adopted: {}, refusals: [] };
      }) as unknown as Parameters<typeof buildDiffTree>[0]['previewOrphanAdoption'],
    });
    expect(seen, 'the preview saw a row the filter should have dropped').toEqual([healthy]);
    expect(node.unreadableOrphans).toEqual([null, 'Gone']);
  });

  const twin = (physicalId: string, properties: unknown = {}) => ({
    logicalId: 'Twin',
    orphanedAt: 1,
    state: { physicalId, resourceType: 'AWS::SQS::Queue', properties },
  });

  it('DROPS every row sharing a `logicalId`, naming each, and previews the rest', async () => {
    const seen: unknown[] = [];
    const node = await diffWithPreview(
      record([healthy, twin('live-1'), twin('live-2')] as unknown),
      seen
    );
    expect(seen, 'a row sharing its id reached the adoption preview').toEqual([healthy]);
    expect(node.unreadableOrphans, 'the rows sharing an id were not both named').toEqual([
      'Twin',
      'Twin',
    ]);
    expect(warnings()).toContain('2 rollback-orphan record(s)');
    expect(warnings()).toContain('share it with another row');
    expect(node.blocking.join('\n')).not.toContain('carry a');
  });

  it('DROPS both rows of a shared id even when one of them is only torn in a map', async () => {
    const seen: unknown[] = [];
    const node = await diffWithPreview(
      record([healthy, twin('live-1', 'abcdef'), twin('live-2')] as unknown),
      seen
    );
    expect(seen).toEqual([healthy]);
    expect(node.unreadableOrphans).toEqual(['Twin', 'Twin']);
  });

  it('CONTROL: the same two rows under DISTINCT ids both reach the preview', async () => {
    const seen: unknown[] = [];
    const other = { ...twin('live-2'), logicalId: 'Other' };
    const node = await diffWithPreview(record([twin('live-1'), other] as unknown), seen);
    expect(seen).toEqual([twin('live-1'), other]);
    expect(node.unreadableOrphans).toEqual([]);
    expect(warnings()).not.toContain('rollback-orphan record');
  });

  it('CONTROL: a list whose every row is usable is passed through untouched', async () => {
    const seen: unknown[] = [];
    const node = await buildDiffTree({
      stackName: STACK,
      displayName: STACK,
      region: REGION,
      template,
      nestedTemplates: {},
      recursive: false,
      isNestedChild: false,
      stateBackend: {
        getState: async (name: string) =>
          name === STACK ? { state: record([healthy] as unknown), etag: 'fake' } : null,
      } as unknown as S3StateBackend,
      diffCalculator: new DiffCalculator(),
      previewOrphanAdoption: (async (state: StackState) => {
        seen.push(...(state.orphans ?? []));
        return { adopted: {}, refusals: [] };
      }) as unknown as Parameters<typeof buildDiffTree>[0]['previewOrphanAdoption'],
    });
    expect(seen).toEqual([healthy]);
    expect(node.unreadableOrphans).toEqual([]);
    expect(warnings()).not.toContain('rollback-orphan record');
  });
});
