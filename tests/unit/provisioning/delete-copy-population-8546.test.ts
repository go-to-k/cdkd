/**
 * go-to-k/cdkd#8546: every type whose create may make a same-service copy
 * (a replica, a replication destination, a multi-region peer) has a verdict
 * on whether its ordinary delete leaves that copy unnamed:
 *
 * - a `DELETE_COMPANION_ROWS` row marked `namesSameServiceCopy`: the delete
 *   leaves it, and cdkd names it;
 * - a `DELETE_COPY_VERDICTS` entry: the delete removes it, or there is no
 *   service-created copy;
 * - or a line of `scripts/delete-copy-unreviewed-baseline.txt`, a ratchet that
 *   only shrinks.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DELETE_COPY_VERDICTS,
  deleteCopyPopulation,
  isCopyAction,
  isCopyProperty,
} from '../../../scripts/delete-copy-population.ts';
import { deleteCompanionPopulation } from '../../../scripts/cc-delete-companion-population.ts';
import { parseBaseline } from '../../../scripts/cc-model-dependent-delete-population.ts';
import { DELETE_COMPANION_ROWS } from '../../../src/provisioning/cloud-control/delete-companions.js';

const root = resolve(__dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8');

const population = deleteCopyPopulation(
  read('tests/fixtures/cfn-create-handler-actions.json'),
  read('tests/fixtures/cfn-update-handler-actions.json'),
  [read('tests/fixtures/cfn-registry-property-shapes.json'), read('tests/fixtures/cfn-registry-scalar-types.json')]
);
const baseline = parseBaseline(read('scripts/delete-copy-unreviewed-baseline.txt'));
const copyRows = new Set(
  Object.entries(DELETE_COMPANION_ROWS)
    .filter(([, row]) => row.namesSameServiceCopy === true)
    .map(([type]) => type)
);
const verdicts = new Set(Object.keys(DELETE_COPY_VERDICTS));

describe('same-service copy population (#8546)', () => {
  it('the capture is the full schema bundle, and the population is not vacuous', () => {
    // Literal floors, not read from the pool they guard.
    expect(
      Object.keys(JSON.parse(read('tests/fixtures/cfn-create-handler-actions.json')).createActions)
        .length
    ).toBeGreaterThanOrEqual(1800);
    expect(
      Object.keys(JSON.parse(read('tests/fixtures/cfn-update-handler-actions.json')).updateActions)
        .length
    ).toBeGreaterThanOrEqual(1500);
    expect(population.size).toBeGreaterThanOrEqual(55);
  });

  it('flags the measured EFS replication, and the known copies, by their create actions', () => {
    expect(population.get('AWS::EFS::FileSystem')).toEqual([
      'create:elasticfilesystem:CreateReplicationConfiguration',
      'property:ReplicationConfiguration',
      'update:elasticfilesystem:CreateReplicationConfiguration',
    ]);
    // Reached only through a property or the update handler.
    expect(population.get('AWS::Redshift::Cluster')).toContain('property:DestinationRegion');
    expect(population.get('AWS::Redshift::Cluster')).toContain('update:redshift:EnableSnapshotCopy');
    expect(population.get('AWS::DLM::LifecyclePolicy')).toContain(
      'property:PolicyDetails.Schedules[].CrossRegionCopyRules'
    );
    expect(population.get('AWS::Backup::BackupPlan')).toContain(
      'property:BackupPlan.BackupPlanRule[].CopyActions'
    );
    for (const type of [
      'AWS::SecretsManager::Secret',
      'AWS::DynamoDB::GlobalTable',
      'AWS::KMS::ReplicaKey',
      'AWS::S3::Bucket',
      'AWS::Synthetics::Canary',
      'AWS::RDS::DBInstance',
      'AWS::ECR::ReplicationConfiguration',
      'AWS::RedshiftServerless::Namespace',
      'AWS::PaymentCryptography::Key',
      'AWS::ODB::AutonomousDatabase',
    ]) {
      expect(population.has(type), type).toBe(true);
    }
  });

  it('reads a copy from the action, not from a read of one', () => {
    expect(isCopyAction('elasticfilesystem:CreateReplicationConfiguration')).toBe(true);
    expect(isCopyAction('kms:ReplicateKey')).toBe(true);
    expect(isCopyAction('ec2:CopySnapshot')).toBe(true);
    expect(isCopyAction('redshift-serverless:CreateSnapshotCopyConfiguration')).toBe(true);
    expect(isCopyAction('elasticfilesystem:DescribeReplicationConfigurations')).toBe(false);
    expect(isCopyAction('rds:DescribeGlobalClusters')).toBe(false);
    expect(isCopyAction('dynamodb:CreateTable')).toBe(false);
  });

  it('reads a copy from a property that asks for one, not from one that reports or sizes it', () => {
    expect(isCopyProperty('DestinationRegion')).toBe(true);
    expect(isCopyProperty('ReplicationRegions')).toBe(true);
    expect(isCopyProperty('PolicyDetails.Schedules[].CrossRegionCopyRules[]')).toBe(true);
    expect(isCopyProperty('Replicas[].ReplicationStatus')).toBe(false);
    expect(isCopyProperty('ReplicationFactor')).toBe(false);
    expect(isCopyProperty('NumReplicasPerShard')).toBe(false);
  });

  it('every type of the population has a verdict', () => {
    const inBaseline = new Set(baseline);
    const undecided = [...population.keys()].filter(
      (t) => !copyRows.has(t) && !verdicts.has(t) && !inBaseline.has(t)
    );
    expect(
      undecided,
      "measure each type's delete on AWS and add a DELETE_COMPANION_ROWS row (namesSameServiceCopy) " +
        'or a DELETE_COPY_VERDICTS entry; never add it to the baseline'
    ).toEqual([]);
  });

  it('every type measured leaving its copy is a row that names it', () => {
    for (const type of [
      'AWS::EFS::FileSystem',
      'AWS::ECR::ReplicationConfiguration',
      'AWS::RDS::DBInstance',
      // go-to-k/cdkd#8557: the copied snapshots stay in the destination region.
      'AWS::Redshift::Cluster',
      'AWS::RedshiftServerless::Namespace',
      // go-to-k/cdkd#8558: a switched-over deployment leaves the renamed old instance.
      'AWS::RDS::Deployment',
    ]) {
      expect(copyRows.has(type), type).toBe(true);
    }
    expect(DELETE_COMPANION_ROWS['AWS::EFS::FileSystem']!.warnIfDeleteFails).toBe(true);
  });

  it('verdicts, rows and the baseline name only population types, each once', () => {
    expect([...verdicts].filter((t) => !population.has(t))).toEqual([]);
    expect([...copyRows].filter((t) => !population.has(t))).toEqual([]);
    expect([...copyRows].filter((t) => verdicts.has(t))).toEqual([]);
    expect(baseline.filter((t) => copyRows.has(t) || verdicts.has(t))).toEqual([]);
    expect(baseline.filter((t) => !population.has(t))).toEqual([]);
    expect(baseline.length).toBe(new Set(baseline).size);
    // The ratchet's ceiling: a literal, lowered when a line leaves.
    expect(baseline.length).toBeLessThanOrEqual(1);
  });

  it("a cross-service verdict is a type #8232's population decides", () => {
    const crossService = deleteCompanionPopulation(
      read('tests/fixtures/cfn-create-handler-verbs.json'),
      read('tests/fixtures/cfn-delete-handler-actions.json')
    );
    const cross = Object.entries(DELETE_COPY_VERDICTS)
      .filter(([, v]) => v.kind === 'cross-service')
      .map(([t]) => t);
    expect(cross.filter((t) => !crossService.has(t))).toEqual([]);
  });

  it('every verdict carries its evidence', () => {
    expect(
      Object.entries(DELETE_COPY_VERDICTS)
        .filter(([, v]) => v.evidence.trim() === '')
        .map(([t]) => t)
    ).toEqual([]);
  });
});
