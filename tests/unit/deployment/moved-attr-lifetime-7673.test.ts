/**
 * go-to-k/cdkd#7673 (the class of #7292): every in-place derived-attribute row
 * says what happens to its OLD value, and the set the rollback replay and
 * `cdkd drift --revert` read for moved values is DERIVED from those verdicts.
 * A new row with no verdict fails here, so a type cannot be silently missing
 * from the moved set again (#7292 missed the DynamoDB stream ARN).
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  HAND_MOVED_ATTR_LIFETIMES,
  TAKEN_AWAY_MOVED_ATTRS,
  derivedAttrRows,
  generatedRowLifetime,
  movedAttrLifetime,
} from '../../../src/analyzer/diff-calculator/moved-attr-lifetime.js';
import {
  IN_PLACE_UPDATE_ATTRS_MOVED_BY,
  IN_PLACE_UPDATE_DERIVED_ATTRS,
} from '../../../src/analyzer/diff-calculator/shared.js';
import { REVISIONED_ARN_TYPES } from '../../../scripts/gen-in-place-attr-coverage.ts';
import {
  revertMayMoveRevision,
  revisionMovesOfReRecords,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const rows = derivedAttrRows();
const key = (type: string, attribute: string): string => `${type}.${attribute}`;

/** A distinctive recorded value for `attribute` (never a bare number). */
const valueOf = (type: string, attribute: string, n: number): string =>
  `arn:aws:test:us-east-1:123456789012:${type.replace(/::/g, '-')}/${attribute}/v${n}`;

const record = (type: string, attributes: Record<string, unknown>): ResourceState => ({
  physicalId: 'p',
  resourceType: type,
  properties: {},
  attributes,
  provisionedBy: 'sdk',
});

const updateOp = (type: string, attributes: Record<string, unknown>): CompletedOperation => ({
  logicalId: 'Up',
  changeType: 'UPDATE',
  resourceType: type,
  provisionedBy: 'sdk',
  physicalId: 'p',
  previousState: record(type, attributes),
  oldResourceRetained: false,
});

describe('moved-attribute lifetimes (#7673)', () => {
  it('reads every table: a floor per row source', () => {
    const per = new Map<string, number>();
    for (const r of rows) per.set(r.source, (per.get(r.source) ?? 0) + 1);
    // Literal floors: a table the walk stopped reading drops to zero.
    expect(per.get('hand')).toBeGreaterThanOrEqual(6);
    expect(per.get('status')).toBeGreaterThanOrEqual(20);
    expect(per.get('revision')).toBeGreaterThanOrEqual(1);
    expect(per.get('moved-by')).toBeGreaterThanOrEqual(60);
    expect(per.get('generated')).toBeGreaterThanOrEqual(1000);
  });

  it('classifies every derived-attribute row', () => {
    const unclassified = rows
      .filter((r) => movedAttrLifetime(r.type, r.attribute, r.source) === undefined)
      .map((r) => `${r.source} ${key(r.type, r.attribute)}`);
    expect(unclassified).toEqual([]);
  });

  it('keeps no hand verdict for a row that does not exist', () => {
    const existing = new Set(rows.map((r) => key(r.type, r.attribute)));
    const dead = Object.entries(HAND_MOVED_ATTR_LIFETIMES).flatMap(([type, attrs]) =>
      Object.keys(attrs)
        .map((attribute) => key(type, attribute))
        .filter((k) => !existing.has(k))
    );
    expect(dead).toEqual([]);
  });

  it('leaves a row of no known shape unclassified, so the invariant fails on it', () => {
    expect(generatedRowLifetime('EndpointAddress')).toBeUndefined();
    expect(generatedRowLifetime('StreamArn')).toBeUndefined();
    expect(generatedRowLifetime('LastUpdatedTime')).toBe('status');
    expect(generatedRowLifetime('Status.Error.Message')).toBe('status');
    expect(generatedRowLifetime('LatestVersion')).toBe('stays-usable');
    // A hand-table row without a hand verdict is unclassified too.
    expect(movedAttrLifetime('AWS::Example::Thing', 'Arn', 'moved-by')).toBeUndefined();
    expect(movedAttrLifetime('AWS::Example::Thing', 'Arn', 'hand')).toBeUndefined();
  });

  it('derives the moved set from exactly the taken-away rows', () => {
    const taken = new Set(
      rows
        .filter((r) => movedAttrLifetime(r.type, r.attribute, r.source) === 'taken-away')
        .map((r) => key(r.type, r.attribute))
    );
    const derived = new Set(
      Object.entries(TAKEN_AWAY_MOVED_ATTRS).flatMap(([type, attrs]) =>
        [...attrs].map((attribute) => key(type, attribute))
      )
    );
    expect(derived).toEqual(taken);
    // The population, pinned as a literal: a verdict that flips shows here.
    expect([...derived].sort()).toEqual([
      'AWS::Batch::JobDefinition.JobDefinitionArn',
      'AWS::CodeCommit::Repository.Arn',
      'AWS::CodeCommit::Repository.CloneUrlHttp',
      'AWS::CodeCommit::Repository.CloneUrlSsh',
      'AWS::CodeCommit::Repository.Name',
      'AWS::Deadline::Monitor.Url',
      'AWS::DocDB::DBCluster.PortAsString',
      'AWS::DynamoDB::GlobalTable.StreamArn',
      'AWS::DynamoDB::Table.StreamArn',
      'AWS::EC2::GatewayRouteTableAssociation.AssociationId',
      'AWS::EC2::Instance.PrivateDnsName',
      'AWS::EC2::Instance.PublicDnsName',
      'AWS::EC2::Instance.PublicIp',
      'AWS::EC2::Subnet.Ipv6CidrBlocks',
      'AWS::EC2::VPCEndpoint.DnsEntries',
      'AWS::EC2::VPCEndpoint.NetworkInterfaceIds',
      'AWS::FraudDetector::Detector.DetectorVersionId',
      'AWS::IAM::Group.Arn',
      'AWS::IAM::User.Arn',
      'AWS::Neptune::DBCluster.Port',
      'AWS::RDS::DBCluster.Endpoint',
      'AWS::RDS::DBCluster.Endpoint.Port',
      'AWS::RDS::DBCluster.MasterUserSecret.SecretArn',
      'AWS::RDS::DBInstance.Endpoint',
      'AWS::RDS::DBInstance.Endpoint.Port',
      'AWS::RDS::DBInstance.ListenerEndpoint',
      'AWS::RDS::DBInstance.ListenerEndpoint.Port',
      'AWS::RDS::DBInstance.MasterUserSecret.SecretArn',
      'AWS::RolesAnywhere::CRL.AliasArn',
      'AWS::RolesAnywhere::Profile.AliasArn',
      'AWS::RolesAnywhere::TrustAnchor.AliasArn',
      'AWS::ServiceCatalog::CloudFormationProduct.ProvisioningArtifactIds',
    ]);
  });

  // Driven through each entry point's OWN input selection: the rollback
  // replay's (`revertMayMoveRevision` over an UPDATE op's old record) and the
  // drift revert's (`revisionMovesOfReRecords` over the re-recorded identity).
  it.each(rows.map((r) => [key(r.type, r.attribute), r] as const))(
    '%s: both paths treat it as moved exactly when it is taken away',
    (_name, r) => {
      const takenAway = movedAttrLifetime(r.type, r.attribute, r.source) === 'taken-away';
      const old = valueOf(r.type, r.attribute, 1);
      expect(revertMayMoveRevision(updateOp(r.type, { [r.attribute]: old }))).toBe(takenAway);
      const moves: RevisionMoves = revisionMovesOfReRecords(
        { Up: record(r.type, { [r.attribute]: old }) },
        new Map([['Up', { attributes: { [r.attribute]: valueOf(r.type, r.attribute, 2) } }]])
      );
      expect(moves.size).toBe(takenAway ? 1 : 0);
    }
  );

  it('reads every row the merged tables hold, so a new table cannot go unread', () => {
    const read = new Set(rows.map((r) => key(r.type, r.attribute)));
    const merged = [
      ...Object.entries(IN_PLACE_UPDATE_DERIVED_ATTRS).flatMap(([type, attrs]) =>
        [...attrs].map((attribute) => key(type, attribute))
      ),
      ...Object.entries(IN_PLACE_UPDATE_ATTRS_MOVED_BY).flatMap(([type, attrs]) =>
        Object.keys(attrs).map((attribute) => key(type, attribute))
      ),
    ];
    expect(merged.filter((k) => !read.has(k))).toEqual([]);
  });

  it('leaves an identity-shaped generated name to a hand verdict', () => {
    for (const name of [
      'LatestVersionArn',
      'Version.Arn',
      'VersionId',
      'RevisionId',
      'Version.DataSetArns',
    ]) {
      expect(generatedRowLifetime(name)).toBeUndefined();
    }
    // Only an anchored update time is a status: a name merely containing
    // `Update` is not.
    expect(generatedRowLifetime('UpdateTargetArn')).toBeUndefined();
    expect(generatedRowLifetime('UpdatePolicy')).toBeUndefined();
  });

  it('takes away the revision ARN of every type whose ARN carries its revision', () => {
    for (const type of REVISIONED_ARN_TYPES) {
      expect(TAKEN_AWAY_MOVED_ATTRS[type]?.size ?? 0).toBeGreaterThan(0);
    }
  });

  it('moves no list value: no token to match (bound)', () => {
    const type = 'AWS::EC2::VPCEndpoint';
    expect(TAKEN_AWAY_MOVED_ATTRS[type]?.has('NetworkInterfaceIds')).toBe(true);
    const ids = (n: number): string[] => [`eni-0000000000000000${n}`];
    expect(revertMayMoveRevision(updateOp(type, { NetworkInterfaceIds: ids(1) }))).toBe(false);
    const moves = revisionMovesOfReRecords(
      { Up: record(type, { NetworkInterfaceIds: ids(1) }) },
      new Map([['Up', { attributes: { NetworkInterfaceIds: ids(2) } }]])
    );
    expect(moves.size).toBe(0);
  });

  it('moves no bare number: no token to match', () => {
    const op = updateOp('AWS::Neptune::DBCluster', { Port: '8182' });
    expect(revertMayMoveRevision(op)).toBe(false);
  });
});
