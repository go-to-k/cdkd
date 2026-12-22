import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// No real AWS client: the create-only DescribeType prefetch reads the process-global client
// factory.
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
import {
  buildDiffTree,
  diffTreeToJson,
  nodeHasChanges,
  renderDiffTree,
} from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { ResourceState, StackOrphanRecord } from '../../../src/types/state.js';

const STACK = 'S';
const REGION = 'us-east-1';

/** Not a one-letter id: the warning text contains 'A', so toContain(id) could not fail. */
const TORN_ID = 'ParamZeta';

function template(): CloudFormationTemplate {
  return {
    Resources: { [TORN_ID]: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
  };
}

function entry(properties: unknown): ResourceState {
  return {
    physicalId: 'pid',
    resourceType: 'AWS::SSM::Parameter',
    properties: properties as Record<string, unknown>,
  };
}

function record(properties: unknown, extra: Partial<StackState> = {}): StackState {
  return {
    stackName: STACK,
    region: REGION,
    version: 10,
    resources: { [TORN_ID]: entry(properties) },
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
    children?: Record<string, StackState>;
    recursive?: boolean;
    tpl?: CloudFormationTemplate;
    previewOrphanAdoption?: Parameters<typeof buildDiffTree>[0]['previewOrphanAdoption'];
  } = {}
) {
  return buildDiffTree({
    stackName: STACK,
    displayName: STACK,
    region: REGION,
    template: extra.tpl ?? template(),
    nestedTemplates: {},
    recursive: extra.recursive ?? false,
    stateBackend: backendHolding({ [STACK]: state, ...(extra.children ?? {}) }),
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
    ...(extra.previewOrphanAdoption && { previewOrphanAdoption: extra.previewOrphanAdoption }),
  });
}

function warnings(): string {
  return (getLogger().warn as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .map((args) => String(args[0]))
    .join('\n');
}

describe('cdkd diff over an unreadable properties bag (issue go-to-k/cdkd#3191)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports instead of refusing, and names the record', async () => {
    const node = await diff(record('abcdef'));
    expect(node.changes.get(TORN_ID)?.changeType).toBe('UPDATE');
    expect(warnings()).toContain(TORN_ID);
    expect(warnings()).toContain("'properties' map cannot be read");
  });

  it('names the stack and region the CALLER resolved, not the record self-report', async () => {
    const state = record('abcdef');
    state.stackName = 'prod-payments';
    state.region = 'us-west-2';
    await diff(state);
    expect(warnings()).toContain(`State for ${STACK} (${REGION})`);
    expect(warnings()).toContain(`cdkd state show ${STACK} --stack-region ${REGION} --json`);
    expect(warnings()).not.toContain('prod-payments');
    expect(warnings()).not.toContain('us-west-2');
  });

  it('invents no per-character rows from a string bag', async () => {
    const node = await diff(record('abcdef'));
    const changes = node.changes.get(TORN_ID)?.propertyChanges ?? [];
    expect(changes.map((c) => c.path)).toEqual(['Value']);
  });

  it('warns that the preview itself is wrong, and that deploy will refuse', async () => {
    await diff(record(null));
    expect(warnings()).toContain('Continuing with those maps EMPTY');
    expect(warnings()).toContain("Do NOT run 'cdkd deploy' against this record");
    expect(warnings()).toContain('previews as an addition');
    expect(warnings()).toContain('DELETE row shows an empty previous side');
  });

  it('says nothing for a healthy record', async () => {
    const node = await diff(record({ Value: 'x' }));
    expect(node.changes.get(TORN_ID)?.changeType).toBe('NO_CHANGE');
    expect(warnings()).not.toContain("'properties' map cannot be read");
  });

  it('says nothing for a record whose bag is genuinely empty', async () => {
    await diff(record({}));
    expect(warnings()).not.toContain("'properties' map cannot be read");
  });

  it('repairs a DELETED child rather than aborting the whole tree', async () => {
    const parent: StackState = {
      ...record({}),
      resources: {
        Child: {
          physicalId: 'c',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: {},
        },
      },
    };
    const node = await diff(parent, {
      recursive: true,
      tpl: { Resources: {} },
      children: { [`${STACK}~Child`]: { ...record('abcdef'), stackName: `${STACK}~Child` } },
    });
    const child = node.children.find((c) => c.stackName === `${STACK}~Child`);
    expect(child).toBeDefined();
    expect(child!.changes.get(TORN_ID)?.changeType).toBe('DELETE');
    expect(warnings()).toContain(`State for '${STACK}~Child'`);
    expect(warnings()).toContain(TORN_ID);
  });

  it('repairs a torn ADOPTED rollback-orphan record spliced in after the load', async () => {
    const orphanId = 'AdoptedGamma';
    const orphanRecord: StackOrphanRecord = {
      logicalId: orphanId,
      state: entry('abcdef'),
    } as unknown as StackOrphanRecord;
    const state = record({ Value: 'x' }, { orphans: [orphanRecord] });
    const tpl: CloudFormationTemplate = {
      Resources: {
        [TORN_ID]: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } },
        [orphanId]: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'y' } },
      },
    };
    const node = await diff(state, {
      tpl,
      previewOrphanAdoption: async () => ({
        adopted: { [orphanId]: entry('abcdef') },
        refusals: [],
      }),
    });
    expect(node.changes.get(orphanId)?.changeType).toBe('UPDATE');
    expect(warnings()).toContain(orphanId);
    expect((node.changes.get(orphanId)?.propertyChanges ?? []).map((c) => c.path)).toEqual([
      'Value',
    ]);
  });

  it('says nothing about adoption when every adopted record is healthy', async () => {
    const orphanId = 'AdoptedGamma';
    const state = record({ Value: 'x' }, {
      orphans: [{ logicalId: orphanId, state: entry({ Value: 'y' }) } as unknown as StackOrphanRecord],
    });
    const tpl: CloudFormationTemplate = {
      Resources: {
        [TORN_ID]: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } },
        [orphanId]: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'y' } },
      },
    };
    await diff(state, {
      tpl,
      previewOrphanAdoption: async () => ({
        adopted: { [orphanId]: entry({ Value: 'y' }) },
        refusals: [],
      }),
    });
    expect(warnings()).not.toContain("'properties' map cannot be read");
    expect(warnings()).not.toContain('cannot be read as resources');
  });

  it('drops an unreadable ENTRY before repairing properties, so a typeless torn row is reported once', async () => {
    const state = record('abcdef', {
      resources: {
        AlphaNull: null as unknown as ResourceState,
        BetaTypeless: { physicalId: 'p', properties: 'x' } as unknown as ResourceState,
        [TORN_ID]: entry('abcdef'),
      },
    });
    const node = await diff(state);
    expect(node.unreadable).toEqual(['AlphaNull', 'BetaTypeless']);
    const calls = (getLogger().warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(
      (args) => String(args[0])
    );
    const entriesWarning = calls.filter((m) => m.includes('cannot be read as resources'));
    const propertiesWarning = calls.filter((m) => m.includes("'properties' map cannot be read"));
    expect(entriesWarning).toHaveLength(1);
    expect(propertiesWarning).toHaveLength(1);
    expect(entriesWarning[0]).toContain('AlphaNull');
    expect(entriesWarning[0]).toContain('BetaTypeless');
    expect(propertiesWarning[0]).toContain(TORN_ID);
    expect(propertiesWarning[0]).not.toContain('BetaTypeless');
  });

  it('drops an unreadable ORPHAN record BEFORE the adoption preview reads it', async () => {
    // The stand-in planner must dereference what the real one does, or a torn record would not
    // throw here.
    const healthyId = 'AdoptedGamma';
    // Keep every shape: a `!= null` guard would still admit the string, number and typeless
    // object.
    const orphans = [
      { logicalId: 'TornNull', state: null },
      { logicalId: 'TornString', state: 'abcdef' },
      { logicalId: 4242, state: null },
      { logicalId: 'TornNumber', state: 5 },
      { logicalId: 'TornTypeless', state: { physicalId: 'p', properties: {} } },
      { logicalId: 'TornAbsent' },
      7,
      null,
      { logicalId: healthyId, state: entry({ Value: 'y' }) },
    ] as unknown as StackOrphanRecord[];
    const tpl: CloudFormationTemplate = {
      Resources: {
        [TORN_ID]: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } },
        [healthyId]: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'y' } },
      },
    };
    let previewed: readonly unknown[] = [];
    const node = await diff(record({ Value: 'x' }, { orphans }), {
      tpl,
      previewOrphanAdoption: async (state) => {
        previewed = state.orphans ?? [];
        for (const orphanRecord of previewed as StackOrphanRecord[]) {
          const { logicalId, state: entryState } = orphanRecord;
          void `${logicalId} ${entryState.resourceType}`;
        }
        return { adopted: { [healthyId]: entry({ Value: 'y' }) }, refusals: [] };
      },
    });
    expect(previewed).toHaveLength(1);
    expect((previewed[0] as StackOrphanRecord).logicalId).toBe(healthyId);
    expect(node.changes.get(healthyId)?.changeType).toBe('NO_CHANGE');
    // Eight torn records against a five-name cap, so the last three appear only in the overflow
    // count.
    const entriesWarning = warnings()
      .split('\n')
      .filter((m) => m.includes('cannot be read as resources'));
    expect(entriesWarning).toHaveLength(1);
    expect(entriesWarning[0]).toContain("rollback-orphan record(s) in 'orphans'");
    expect(entriesWarning[0]).not.toContain('resource record(s)');
    for (const id of ['TornNull', 'TornString', 'TornNumber', 'TornTypeless']) {
      expect(entriesWarning[0], id).toContain(id);
    }
    expect(entriesWarning[0]).toContain('<unrenderable>');
    expect(entriesWarning[0]).toContain('8 rollback-orphan record(s)');
    expect(entriesWarning[0]).toContain('and 3 more');
    expect(entriesWarning[0]).not.toContain('4242');
    expect(entriesWarning[0]).not.toContain(healthyId);
    expect(node.unreadableOrphans).toEqual([
      'TornNull',
      'TornString',
      null,
      'TornNumber',
      'TornTypeless',
      'TornAbsent',
      null,
      null,
    ]);
    expect(node.unreadable).toEqual([]);
  });

  it('counts a dropped ORPHAN record as a change for --fail, with nothing else changed', async () => {
    // No adoption and a matching template: the torn orphan is the only thing that can count as a
    // change.
    const node = await diff(record({ Value: 'x' }, { orphans: [{ logicalId: 'Torn', state: null }] as unknown as StackOrphanRecord[] }), {
      previewOrphanAdoption: async () => ({ adopted: {}, refusals: [] }),
    });
    expect(node.changes.get(TORN_ID)?.changeType).toBe('NO_CHANGE');
    expect(node.adoptedOrphans).toEqual([]);
    expect(node.unreadableOrphans).toEqual(['Torn']);
    expect(nodeHasChanges(node)).toBe(true);
  });

  it('carries a dropped ORPHAN id out to the renderer and to --json', async () => {
    const state = record({ Value: 'x' }, {
      orphans: [{ logicalId: 'TornOrphan', state: null }] as unknown as StackOrphanRecord[],
    });
    const node = await diff(state, {
      previewOrphanAdoption: async () => ({ adopted: {}, refusals: [] }),
    });

    expect(node.unreadableOrphans).toEqual(['TornOrphan']);
    expect(diffTreeToJson(node).unreadableOrphans).toEqual(['TornOrphan']);
    expect(diffTreeToJson(node).unreadable).toEqual([]);

    const lines: string[] = [];
    renderDiffTree(node, true, (m) => lines.push(m));
    const text = lines.join('\n');
    expect(text).toContain('1 state record row(s) could not be read: TornOrphan.');
  });

  it('keeps the LOAD\'s dropped rows ahead of the dropped orphan records, both surviving', async () => {
    const state = record(
      { Value: 'x' },
      {
        resources: {
          [TORN_ID]: entry({ Value: 'x' }),
          AlphaNull: null as unknown as ResourceState,
        },
        orphans: [{ logicalId: 'TornOrphan', state: null }] as unknown as StackOrphanRecord[],
      }
    );
    const node = await diff(state, {
      previewOrphanAdoption: async () => ({ adopted: {}, refusals: [] }),
    });
    expect(node.unreadable).toEqual(['AlphaNull']);
    expect(node.unreadableOrphans).toEqual(['TornOrphan']);
    const rendered: string[] = [];
    renderDiffTree(node, true, (m) => rendered.push(m));
    expect(rendered.join('\n')).toContain(
      '2 state record row(s) could not be read: AlphaNull, TornOrphan.'
    );

    const both = warnings().split('\n');
    const orphanText = both.filter((m) => m.includes("in 'orphans'"));
    const entriesText = both.filter((m) => m.includes('resource record(s)'));
    expect(orphanText).toHaveLength(1);
    expect(entriesText).toHaveLength(1);
    expect(orphanText[0]).toContain("were read from 'orphans'");
    for (const claim of ['not what is damaged', 'is healthy', "not from the 'resources' map"]) {
      expect(orphanText[0], claim).not.toContain(claim);
      expect(entriesText[0], claim).not.toContain(claim);
    }
  });
});
