/**
 * go-to-k/cdkd#8754: Cloud Control refuses every in-place update of a type
 * whose top-level `required` list holds a key that is write-only and
 * create-only (a DataZone project's `DomainIdentifier`): the read model never
 * holds the key, so a patch without it fails model validation, and a patch
 * adding it is a create-only change.
 *
 * The population is derived here from the RAW registry captures, not from the
 * generated snapshots the code reads, and every registry type is walked: each
 * type of the shape must be refused by the deploy's plan check and by
 * `cdkd drift --revert`, and no other type may gain a refusal.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';
import {
  CC_UPDATE_REFUSED_MEMBERS,
  ccUpdateRefusedRevertReason,
  findCcUpdateRefusedMembers,
  requiredWriteOnlyCreateOnlyKeys,
} from '../../../src/provisioning/cc-update-refused-members.js';

type TypesOf<T> = { types: Record<string, T> };
const fixture = <T>(name: string): Record<string, T> =>
  (JSON.parse(readFileSync(`tests/fixtures/${name}`, 'utf8')) as TypesOf<T>).types;

const REQUIRED = fixture<string[][]>('cfn-registry-top-level-required.json');
const CREATE_ONLY = fixture<string[][]>('cfn-registry-create-only-paths.json');
const SECRET_PATHS = fixture<{ writeOnly?: string[][] }>('cfn-registry-secret-paths.json');

const topLevel = (paths: string[][] | undefined): Set<string> =>
  new Set((paths ?? []).filter((path) => path.length === 1).map((path) => path[0]!));

/** Every registry type, with its required write-only create-only top-level keys. */
const POPULATION = new Map<string, string[]>();
for (const [type, required] of Object.entries(REQUIRED)) {
  const writeOnly = topLevel(SECRET_PATHS[type]?.writeOnly);
  const createOnly = topLevel(CREATE_ONLY[type]);
  const keys = [...topLevel(required)].filter((key) => writeOnly.has(key) && createOnly.has(key));
  if (keys.length > 0) POPULATION.set(type, keys);
}

/** A bag declaring every required key of the type. */
function bagOf(type: string): Record<string, unknown> {
  return Object.fromEntries([...topLevel(REQUIRED[type])].map((key) => [key, 'v']));
}

function updateOf(type: string): {
  changes: Map<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
} {
  const bag = bagOf(type);
  return {
    changes: new Map([
      [
        'R',
        {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: type,
          desiredProperties: { ...bag, Description: 'new' },
          propertyChanges: [
            { path: 'Description', oldValue: 'old', newValue: 'new', requiresReplacement: false },
          ],
        },
      ],
    ]),
    stateResources: {
      R: {
        physicalId: 'p',
        resourceType: type,
        provisionedBy: 'cc-api',
        properties: { ...bag, Description: 'old' },
        attributes: {},
        dependencies: [],
      } as ResourceState,
    },
  };
}

describe('every type with a required write-only create-only top-level key (#8754)', () => {
  it('derives a non-empty population from the captures, the measured type in it', () => {
    // A literal floor the derivation does not read: 22 types at the
    // 2026-12-20 schema refresh. A refresh may add types, never empty it.
    expect(POPULATION.size).toBeGreaterThanOrEqual(22);
    expect(POPULATION.get('AWS::DataZone::Project')).toEqual(['DomainIdentifier']);
    expect(Object.keys(REQUIRED).length).toBeGreaterThan(1000);
  });

  it('names the same keys the code derives, for every registry type', () => {
    const mismatched = Object.keys(REQUIRED).filter(
      (type) =>
        JSON.stringify([...requiredWriteOnlyCreateOnlyKeys(type)].sort()) !==
        JSON.stringify([...(POPULATION.get(type) ?? [])].sort())
    );
    expect(mismatched).toEqual([]);
  });

  it("refuses each one's in-place Cloud Control update at the plan, and nothing else", () => {
    const wrong: string[] = [];
    for (const type of Object.keys(REQUIRED)) {
      const { refused } = findCcUpdateRefusedMembers({
        ...updateOf(type),
        routesToCloudControl: () => true,
      });
      const keys = POPULATION.get(type);
      if (keys === undefined) {
        // A listed row may still apply to the bag (none does for a bag of
        // required keys alone); a derived one never may.
        if (refused.length > 0 && !CC_UPDATE_REFUSED_MEMBERS.has(type)) wrong.push(`${type}: refused`);
        continue;
      }
      const derived = refused.filter((hit) => hit.row.paths.every((path) => path.length === 1));
      if (derived.length !== 1) {
        wrong.push(`${type}: ${derived.length} derived refusals`);
        continue;
      }
      if (derived[0]!.row.member !== keys.join(', ')) wrong.push(`${type}: ${derived[0]!.row.member}`);
    }
    expect(wrong).toEqual([]);
  });

  it("refuses each one's drift revert, and no other type's", () => {
    const wrong: string[] = [];
    for (const type of Object.keys(REQUIRED)) {
      const reason = ccUpdateRefusedRevertReason(type, bagOf(type), {});
      const keys = POPULATION.get(type);
      if (keys === undefined) {
        if (reason !== undefined && !CC_UPDATE_REFUSED_MEMBERS.has(type)) wrong.push(type);
      } else if (reason === undefined || !reason.includes(keys.join(', '))) {
        wrong.push(`${type}: ${reason}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('leaves an update the route sends to an SDK provider, and a replacement, alone', () => {
    for (const type of POPULATION.keys()) {
      expect(
        findCcUpdateRefusedMembers({ ...updateOf(type), routesToCloudControl: () => false }).refused
      ).toEqual([]);
      const { changes, stateResources } = updateOf(type);
      const change = changes.get('R')!;
      changes.set('R', {
        ...change,
        propertyChanges: [{ ...change.propertyChanges![0]!, requiresReplacement: true }],
      });
      expect(
        findCcUpdateRefusedMembers({ changes, stateResources, routesToCloudControl: () => true })
          .refused
      ).toEqual([]);
    }
  });
});

describe('which Project updates reach the refusal (#8754)', () => {
  const TYPE = 'AWS::DataZone::Project';
  const refusedWith = (rows: PropertyChange[]): number => {
    const { changes, stateResources } = updateOf(TYPE);
    changes.set('R', { ...changes.get('R')!, propertyChanges: rows });
    return findCcUpdateRefusedMembers({ changes, stateResources, routesToCloudControl: () => true })
      .refused.length;
  };
  const getAtt = { 'Fn::GetAtt': ['Up', 'Label'] };

  it('leaves a value read from an updated resource alone: it may not move', () => {
    expect(
      refusedWith([
        {
          path: 'Description',
          oldValue: 'same',
          newValue: 'same',
          requiresReplacement: false,
          inPlacePropagated: true,
        },
      ])
    ).toBe(0);
  });

  it('leaves a replacement ceiling alone: the read value may move, and the project is re-created', () => {
    expect(
      refusedWith([
        { path: 'Description', oldValue: 'old', newValue: 'new', requiresReplacement: false },
        {
          path: 'ProjectCategory',
          oldValue: 'c',
          newValue: getAtt,
          requiresReplacement: true,
          inPlacePropagated: true,
        },
      ])
    ).toBe(0);
  });

  it('leaves the project of a replaced domain alone: its new DomainIdentifier re-creates it', () => {
    expect(
      refusedWith([
        {
          path: 'DomainIdentifier',
          oldValue: 'dzd_old',
          newValue: { 'Fn::GetAtt': ['Domain', 'Id'] },
          requiresReplacement: true,
          replacementPropagated: true,
        },
      ])
    ).toBe(0);
  });

  it('leaves a mutable value read from a replaced resource alone: the attribute may not move', () => {
    expect(
      refusedWith([
        {
          path: 'Description',
          oldValue: 'us-east-1a',
          newValue: { 'Fn::GetAtt': ['Subnet', 'AvailabilityZone'] },
          requiresReplacement: false,
          replacementPropagated: true,
        },
      ])
    ).toBe(0);
  });

  it('leaves a changed value known only after deploy alone: it may resolve to the record', () => {
    expect(
      refusedWith([
        {
          path: 'Description',
          oldValue: 'us-east-1a',
          newValue: 'us-east-1a',
          requiresReplacement: false,
          newValueKnownAfterDeploy: true,
          newValueTemplate: { 'Fn::GetAtt': ['Subnet', 'AvailabilityZone'] },
        },
      ])
    ).toBe(0);
  });

  it('leaves an unsettled key the template and record agree on alone: AWS may match', () => {
    for (const value of [undefined, 'same']) {
      expect(
        refusedWith([
          {
            path: 'Description',
            oldValue: value,
            newValue: value,
            requiresReplacement: false,
            unsettled: true,
          },
        ])
      ).toBe(0);
    }
  });

  it('refuses a certain change beside a propagated one', () => {
    expect(
      refusedWith([
        { path: 'Description', oldValue: 'old', newValue: 'new', requiresReplacement: false },
        {
          path: 'ProjectCategory',
          oldValue: 'c',
          newValue: { 'Fn::GetAtt': ['Other', 'Label'] },
          requiresReplacement: false,
          replacementPropagated: true,
        },
      ])
    ).toBe(1);
  });

  it('refuses the removal of a property recorded as a dynamic reference', () => {
    expect(
      refusedWith([
        {
          path: 'Description',
          oldValue: '{{resolve:secretsmanager:s:SecretString:k}}',
          newValue: undefined,
          requiresReplacement: false,
        },
      ])
    ).toBe(1);
  });

  it('leaves a dynamic reference that may resolve to the recorded value alone', () => {
    expect(
      refusedWith([
        {
          path: 'Description',
          oldValue: 'text',
          newValue: '{{resolve:ssm:/p}}',
          requiresReplacement: false,
        },
      ])
    ).toBe(0);
  });
});

describe('drift --revert judges a listed #8140 row against the live values (#8754)', () => {
  const TYPE = 'AWS::Wisdom::MessageTemplate';
  const withAttachment = (name: string): Record<string, unknown> => ({
    MessageTemplateAttachments: [{ AttachmentName: name, S3PresignedUrl: 'u' }],
  });

  it('refuses a revert keeping an attachment name AWS holds', () => {
    expect(
      ccUpdateRefusedRevertReason(TYPE, withAttachment('a.txt'), withAttachment('a.txt'))
    ).toContain('MessageTemplateAttachments is declared');
  });

  it('leaves a revert renaming the attachment back alone: CC applies it', () => {
    expect(
      ccUpdateRefusedRevertReason(TYPE, withAttachment('a.txt'), withAttachment('b.txt'))
    ).toBeUndefined();
  });

  it('leaves a revert alone when every attachment was deleted out of band', () => {
    expect(ccUpdateRefusedRevertReason(TYPE, withAttachment('a.txt'), {})).toBeUndefined();
  });

  it('refuses an EMR Kerberos revert: the read keeps the object, never the password', () => {
    const kerberos = (attrs: Record<string, unknown>): Record<string, unknown> => ({
      KerberosAttributes: { Realm: 'R', ...attrs },
    });
    expect(
      ccUpdateRefusedRevertReason(
        'AWS::EMR::Cluster',
        kerberos({ KdcAdminPassword: 'p' }),
        kerberos({})
      )
    ).toContain('is declared');
    expect(
      ccUpdateRefusedRevertReason('AWS::EMR::Cluster', kerberos({ KdcAdminPassword: 'p' }), {})
    ).toBeUndefined();
  });

  it('refuses an AmplifyGen3 revert keeping a source production branch', () => {
    const source = (branch: Record<string, unknown>): Record<string, unknown> => ({
      SourceConfig: { GitHubSource: { Repository: 'r', ...branch } },
    });
    expect(
      ccUpdateRefusedRevertReason(
        'AWS::AmplifyGen3::App',
        source({ ProductionBranch: 'main' }),
        source({})
      )
    ).toContain('SourceConfig is declared');
  });
});
