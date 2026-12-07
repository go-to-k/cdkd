import { describe, it, expect, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7851: a Route 53 record renamed in the deploy that replaces its
 * hosted zone. The record's `HostedZoneId` is a propagated replacement CEILING
 * (the new zone's id is unknown), and the rename is a CERTAIN replacement the
 * provider makes. The ceiling must not erase the rename's mark: the diff showed
 * "may require replacement" where the AWS CDK CLI shows `replace`.
 */

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(
          Object.assign(new Error('not authorized'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        ),
    },
  }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { findDestructiveChanges } from '../../../src/analyzer/destructive-changes.js';
import { renderDiffTree } from '../../../src/cli/commands/diff-recursive/render.js';
import type { DiffTreeNode } from '../../../src/cli/commands/diff-recursive/types.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

const HZ = 'AWS::Route53::HostedZone';
const RS = 'AWS::Route53::RecordSet';
const RECORD_BASE = { Type: 'A', TTL: '60', ResourceRecords: ['192.0.2.1'] };

function state(zoneName: string, recordName: string): StackState {
  const resources: Record<string, ResourceState> = {
    Zone: {
      physicalId: 'ZOLD',
      resourceType: HZ,
      properties: { Name: zoneName },
      attributes: {},
      dependencies: [],
    },
    Rec: {
      physicalId: `ZOLD|${recordName}|A`,
      resourceType: RS,
      properties: { ...RECORD_BASE, HostedZoneId: 'ZOLD', Name: recordName },
      attributes: {},
      dependencies: ['Zone'],
    },
  };
  return {
    version: 16,
    stackName: 'S',
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
  } as StackState;
}

function template(zoneName: string, recordName: string): CloudFormationTemplate {
  return {
    Resources: {
      Zone: { Type: HZ, Properties: { Name: zoneName } },
      Rec: {
        Type: RS,
        Properties: { ...RECORD_BASE, HostedZoneId: { Ref: 'Zone' }, Name: recordName },
      },
    },
  } as CloudFormationTemplate;
}

async function diffOf(
  before: [string, string],
  after: [string, string]
): Promise<{ current: StackState; changes: Map<string, ResourceChange> }> {
  const current = state(...before);
  // As the deploy's resolver does: a `Ref` reads the CURRENT physical id.
  const resolveRefs = async (v: unknown): Promise<unknown> => {
    if (Array.isArray(v)) return Promise.all(v.map(resolveRefs));
    if (v !== null && typeof v === 'object') {
      const ref = (v as { Ref?: unknown }).Ref;
      if (typeof ref === 'string') return current.resources[ref]?.physicalId;
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = await resolveRefs(x);
      return out;
    }
    return v;
  };
  const changes = await new DiffCalculator().calculateDiff(
    current,
    template(...after),
    resolveRefs
  );
  return { current, changes };
}

function renderedNote(changes: Map<string, ResourceChange>): string | undefined {
  const node = {
    stackName: 'S',
    displayName: 'S',
    region: 'us-east-1',
    changes: new Map([['Rec', changes.get('Rec')!]]),
    ccApiRoutes: new Map(),
    outputChanges: [],
    adoptedOrphans: [],
    blocking: [],
    unreadable: [],
    unreadableContainers: [],
    unreadableOrphans: [],
    destructiveChanges: [],
    children: [],
  } as unknown as DiffTreeNode;
  const lines: string[] = [];
  renderDiffTree(node, true, (m) => lines.push(m));
  return lines.find((l) => l.includes('[requires replacement: its Name changed'));
}

async function recordImpact(
  before: [string, string],
  after: [string, string]
): Promise<{ impact: string | undefined; providerReplacement: string | undefined }> {
  const { current, changes } = await diffOf(before, after);
  const rec = changes.get('Rec')!;
  const found = findDestructiveChanges('S', changes.values(), current.resources);
  return {
    impact: found.find((c) => c.logicalId === 'Rec')?.impact,
    providerReplacement: rec.providerReplacement,
  };
}

describe('record rename beside a hosted zone replacement (#7851)', () => {
  it('stays a certain replacement when the zone is replaced too', async () => {
    const got = await recordImpact(
      ['old.example.', 'a.old.example.'],
      ['new.example.', 'a.new.example.']
    );
    expect(got.providerReplacement).toBe(
      'its Name changed, and Route 53 keys a record on its name'
    );
    expect(got.impact).toBe('WILL_REPLACE');
  });

  it('is only a possible replacement when the zone is replaced and the name kept', async () => {
    const got = await recordImpact(
      ['old.example.', 'a.example.'],
      ['new.example.', 'a.example.']
    );
    expect(got.providerReplacement).toBeUndefined();
    expect(got.impact).toBe('MAY_REPLACE');
  });

  it('is a certain replacement for a rename alone', async () => {
    const got = await recordImpact(
      ['old.example.', 'a.old.example.'],
      ['old.example.', 'b.old.example.']
    );
    expect(got.impact).toBe('WILL_REPLACE');
  });

  it('says the record may be created first when it is renamed beside a zone replacement', async () => {
    const { changes } = await diffOf(
      ['old.example.', 'a.old.example.'],
      ['new.example.', 'a.new.example.']
    );
    expect(renderedNote(changes)).toContain(
      'deleted, then created again, or created first if a value marked "may require replacement" moves]'
    );
  });

  it('plans the early delete as only possible beside a zone replacement', async () => {
    const before: [string, string] = ['old.example.', 'a.old.example.'];
    const { current, changes } = await diffOf(before, ['new.example.', 'a.new.example.']);
    const rec = findDestructiveChanges('S', changes.values(), current.resources).find(
      (c) => c.logicalId === 'Rec'
    );
    expect(rec?.earlyDelete).toBe('may-during-deploy');
    expect(renderedNote(changes)).toContain(" — if deleted first, a failed deploy's rollback");
  });

  it('plans a certain early delete for a rename alone', async () => {
    const before: [string, string] = ['old.example.', 'a.old.example.'];
    const { current, changes } = await diffOf(before, ['old.example.', 'b.old.example.']);
    const rec = findDestructiveChanges('S', changes.values(), current.resources).find(
      (c) => c.logicalId === 'Rec'
    );
    expect(rec?.earlyDelete).toBe('during-deploy');
  });

  it('keeps the plain note for a rename alone', async () => {
    const { changes } = await diffOf(
      ['old.example.', 'a.old.example.'],
      ['old.example.', 'b.old.example.']
    );
    const note = renderedNote(changes);
    expect(note).toContain('; deleted, then created again]');
    expect(note).not.toContain('created first');
  });
});
