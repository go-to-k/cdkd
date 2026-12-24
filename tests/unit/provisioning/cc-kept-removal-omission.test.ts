/**
 * go-to-k/cdkd#8169: a `kept-cfn-parity` row on a schema-required property
 * (`schemaRequired`). CloudFormation's handler sends the update without the
 * key and AWS keeps the value; a Cloud Control `remove` of it fails model
 * validation. `ccKeptRemovalKeysToOmit` names the keys the update leaves out
 * of both sides of its patch; the deploy and the diff preview never refuse
 * such a removal.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  CC_TOP_LEVEL_REMOVALS,
  ccKeptRemovalKeysToOmit,
  findCcTopLevelRemovalRefusals,
  ccTopLevelRemovalBlockingReason,
  measuredTable,
  refusesRemoval,
  renderCcTopLevelRemovalRefusal,
  type CcRemovalMeasurement,
} from '../../../src/provisioning/cc-top-level-removals.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const SSM = 'AWS::SSM::Association';
const ROW = { measuredOn: '2026-12-12', evidence: '#8169' } as const;
const table = measuredTable([
  [
    'AWS::Test::Thing',
    {
      Name: { ...ROW, verdict: 'kept-cfn-parity', schemaRequired: true, omitRemoval: 'required' },
      Other: { ...ROW, verdict: 'kept-cfn-parity', omitRemoval: 'handler sends an empty call' },
      Kept: { ...ROW, verdict: 'kept-cfn-parity' },
      // A malformed row: the flag without omitRemoval omits nothing.
      Flagged: { ...ROW, verdict: 'kept-cfn-parity', schemaRequired: true },
      Reset: { ...ROW, verdict: 'reset' },
      Refused: { ...ROW, verdict: 'refuse-cfn-fails', cause: 'c', nextStep: 'n' },
    } satisfies Record<string, CcRemovalMeasurement>,
  ],
]);

describe('ccKeptRemovalKeysToOmit (#8169)', () => {
  it.each([
    ['AWS::WAFv2::IPSet', 'IPAddressVersion', 'IPV6'],
    ['AWS::WAFv2::RuleGroup', 'Capacity', 17],
    ['AWS::RedshiftServerless::ExpressConfiguration', 'MaxCapacity', 128],
  ] as const)('keeps %s.%s while still updating the description (#8040)', (type, key, value) => {
    const previous = { [key]: value, Description: 'before' };
    const desired = { Description: 'after' };
    expect([...ccKeptRemovalKeysToOmit(type, desired, previous)]).toEqual([key]);
    expect([...ccKeptRemovalKeysToOmit(type, { ...desired, [key]: value }, previous)]).toEqual([]);
    expect([...ccKeptRemovalKeysToOmit(type, {}, previous)]).toEqual([key]);
  });

  it('omits only removed SegmentDefinition settings that CloudFormation keeps (#8242)', () => {
    const type = 'AWS::CustomerProfiles::SegmentDefinition';
    const previous = {
      Description: 'Old description',
      SegmentSort: { Attributes: [{ Name: 'AccountNumber', Type: 'PROFILE', DataType: 'STRING', Order: 'DESC' }] },
      Tags: [{ Key: 'audit', Value: 'seven' }],
    };
    expect([...ccKeptRemovalKeysToOmit(type, {}, previous)].sort()).toEqual(['Description', 'SegmentSort']);
    expect([...ccKeptRemovalKeysToOmit(type, { Description: 'Changed' }, previous)]).toEqual(['SegmentSort']);
    expect([...ccKeptRemovalKeysToOmit(type, { SegmentSort: previous.SegmentSort }, previous)]).toEqual(['Description']);
  });

  it('names the SSM Association Name removal from the shipped table', () => {
    expect(CC_TOP_LEVEL_REMOVALS.get(SSM)?.['Name']).toMatchObject({
      verdict: 'kept-cfn-parity',
      schemaRequired: true,
    });
    const previous = { Name: 'AWS-UpdateSSMAgent', MaxErrors: '1' };
    expect([...ccKeptRemovalKeysToOmit(SSM, { MaxErrors: '2' }, previous)]).toEqual(['Name']);
  });

  it('omits the four removals #8040 batch 10 measured kept by CloudFormation, and never refuses them', () => {
    const cases: ReadonlyArray<readonly [string, string, unknown]> = [
      ['AWS::S3::Bucket', 'ObjectLockEnabled', true],
      ['AWS::EC2::VPCEndpoint', 'DnsOptions', { DnsRecordIpType: 'dualstack' }],
      ['AWS::AppSync::GraphQLApi', 'MergedApiExecutionRoleArn', 'arn:aws:iam::123456789012:role/r'],
      ['AWS::Cognito::UserPool', 'WebAuthnRelyingPartyID', 'example.com'],
    ];
    for (const [type, key, value] of cases) {
      const previous = { [key]: value, Kept: 'k' };
      expect([...ccKeptRemovalKeysToOmit(type, { Kept: 'k' }, previous)], `${type} ${key}`).toEqual([key]);
      expect([...ccKeptRemovalKeysToOmit(type, { Kept: 'k', [key]: value }, previous)]).toEqual([]);
      const changes = new Map<string, ResourceChange>([
        [
          'R',
          {
            logicalId: 'R',
            changeType: 'UPDATE',
            resourceType: type,
            propertyChanges: [{ path: key, oldValue: value, newValue: undefined, requiresReplacement: false }],
          },
        ],
      ]);
      const stateResources = {
        R: { physicalId: 'p', resourceType: type, properties: previous, attributes: {}, dependencies: [] } as ResourceState,
      };
      expect(findCcTopLevelRemovalRefusals({ changes, stateResources, routesToCloudControl: () => true })).toEqual([]);
    }
    // The relying party id is kept only while no other WebAuthn or MFA setting is declared.
    const pool = 'AWS::Cognito::UserPool';
    const previous = { WebAuthnRelyingPartyID: 'example.com', WebAuthnUserVerification: 'required' };
    expect([...ccKeptRemovalKeysToOmit(pool, { WebAuthnUserVerification: 'required' }, previous)]).toEqual([]);
  });

  it('omits the removals #8040 batch 11 measured kept by CloudFormation, each in its measured shape', () => {
    const cases: ReadonlyArray<readonly [string, string, unknown, readonly string[] | undefined]> = [
      ['AWS::RDS::DBCluster', 'MasterUserSecret', { KmsKeyId: 'k' }, undefined],
      ['AWS::RDS::DBInstance', 'MasterUserSecret', { KmsKeyId: 'k' }, undefined],
      ['AWS::RDS::DBCluster', 'StorageType', 'io1', ['AllocatedStorage', 'Iops']],
      ['AWS::EC2::CapacityReservation', 'EndDate', '2027-12-31T00:00:00Z', ['EndDateType']],
      ['AWS::DataSync::LocationObjectStorage', 'Subdirectory', '/s', undefined],
    ];
    for (const [type, key, value, lifting] of cases) {
      const previous = { [key]: value, Kept: 'k' };
      expect([...ccKeptRemovalKeysToOmit(type, { Kept: 'k' }, previous)], `${type} ${key}`).toEqual([key]);
      expect([...ccKeptRemovalKeysToOmit(type, { Kept: 'k', [key]: value }, previous)]).toEqual([]);
      // Outside the measured shape (the sibling declared) the removal is sent.
      for (const sibling of lifting ?? []) {
        expect([...ccKeptRemovalKeysToOmit(type, { Kept: 'k', [sibling]: 'x' }, previous)]).toEqual([]);
      }
    }
  });

  it('omits a flagged key only when the desired side lacks it and the previous side holds it', () => {
    const omit = (desired: Record<string, unknown> | undefined, previous?: Record<string, unknown>) =>
      [...ccKeptRemovalKeysToOmit('AWS::Test::Thing', desired, previous, table)];
    expect(omit({}, { Name: 'a', Other: 'b' })).toEqual(['Name', 'Other']);
    expect(omit(undefined, { Name: 'a' })).toEqual(['Name']);
    expect(omit({ Name: null }, { Name: 'a' })).toEqual(['Name']);
    expect(omit({ Name: undefined }, { Name: 'a' })).toEqual(['Name']);
    // A desired value is a change, sent as one.
    expect(omit({ Name: 'b' }, { Name: 'a' })).toEqual([]);
    expect(omit({ Name: 'a' }, { Name: 'a' })).toEqual([]);
    // Nothing recorded: nothing to remove.
    expect(omit({}, {})).toEqual([]);
    expect(omit({}, { Name: null })).toEqual([]);
    expect(omit({}, undefined)).toEqual([]);
  });

  it('never names an unflagged row, another verdict, or a type with no row', () => {
    const previous = { Kept: 'x', Reset: 'y', Refused: 'z', Flagged: 'w' };
    expect([...ccKeptRemovalKeysToOmit('AWS::Test::Thing', {}, previous, table)]).toEqual([]);
    expect([...ccKeptRemovalKeysToOmit('AWS::Test::Other', {}, { Name: 'a' }, table)]).toEqual([]);
  });

  it('reads only own keys of the desired bag', () => {
    const desired = Object.create({ Name: 'inherited' }) as Record<string, unknown>;
    expect([...ccKeptRemovalKeysToOmit('AWS::Test::Thing', desired, { Name: 'a' }, table)]).toEqual([
      'Name',
    ]);
  });
});

describe('a kept schema-required removal is never refused (#8169)', () => {
  it('passes the deploy plan check and the diff preview, which share findCcTopLevelRemovalRefusals', () => {
    const change: ResourceChange = {
      logicalId: 'A',
      resourceType: SSM,
      changeType: 'UPDATE',
      propertyChanges: [{ path: 'Name', oldValue: 'AWS-UpdateSSMAgent', newValue: undefined }],
    } as ResourceChange;
    const record = {
      physicalId: 'assoc-id',
      resourceType: SSM,
      properties: { Name: 'AWS-UpdateSSMAgent', Targets: [] },
    } as unknown as ResourceState;
    expect(
      findCcTopLevelRemovalRefusals({ changes: new Map([['A', change]]), stateResources: { A: record } })
    ).toEqual([]);
  });
});

describe('a removal Cloud Control cannot apply while CloudFormation does is refused (#8169)', () => {
  const FLEET = 'AWS::CodeBuild::Fleet';
  const record = {
    physicalId: 'arn:fleet',
    resourceType: FLEET,
    properties: { BaseCapacity: 1, Tags: [{ Key: 'k', Value: 'v' }] },
  } as unknown as ResourceState;
  const refusalsFor = (newValue: unknown) =>
    findCcTopLevelRemovalRefusals({
      changes: new Map([
        [
          'F',
          {
            logicalId: 'F',
            resourceType: FLEET,
            changeType: 'UPDATE',
            propertyChanges: [{ path: 'Tags', oldValue: record.properties['Tags'], newValue }],
          } as ResourceChange,
        ],
      ]),
      stateResources: { F: record },
    });

  it('records the CodeBuild Fleet Tags row as refuse-cc-cannot, refused when emptied', () => {
    expect(CC_TOP_LEVEL_REMOVALS.get(FLEET)?.['Tags']).toMatchObject({
      verdict: 'refuse-cc-cannot',
      refusedWhenEmptied: true,
    });
    expect(refusesRemoval(CC_TOP_LEVEL_REMOVALS.get(FLEET)?.['Tags'])).toBe(true);
  });

  it('refuses a removal and an emptied list, never a non-empty change', () => {
    expect(refusalsFor(undefined).map((r) => [r.property, r.emptied])).toEqual([['Tags', undefined]]);
    expect(refusalsFor([]).map((r) => [r.property, r.emptied])).toEqual([['Tags', true]]);
    const text = renderCcTopLevelRemovalRefusal(refusalsFor([]), 'S');
    expect(text).toContain('Tags is emptied in the template, but CloudFormation removes the tags');
    expect(ccTopLevelRemovalBlockingReason(refusalsFor(undefined)[0]!)).toContain(
      'Tags is removed from the template'
    );
    expect(refusalsFor([{ Key: 'k2', Value: 'v' }])).toEqual([]);
  });

  it('never refuses an emptied list on a row without refusedWhenEmptied', () => {
    const own = measuredTable([
      [FLEET, { Tags: { ...ROW, verdict: 'refuse-cc-cannot', cause: 'c', nextStep: 'n' } }],
    ]);
    const change = {
      logicalId: 'F',
      resourceType: FLEET,
      changeType: 'UPDATE',
      propertyChanges: [{ path: 'Tags', oldValue: [{ Key: 'k' }], newValue: [] }],
    } as ResourceChange;
    expect(
      findCcTopLevelRemovalRefusals({
        changes: new Map([['F', change]]),
        stateResources: { F: record },
        table: own,
      })
    ).toEqual([]);
  });
});
