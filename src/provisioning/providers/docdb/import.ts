import type { DocDBProvider } from '../docdb-provider.js';
import { DescribeDBClustersCommand, DescribeDBInstancesCommand } from '@aws-sdk/client-docdb';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import { clusterAttributes, instanceAttributes } from './shared.js';

export async function importImpl(
  this: DocDBProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  switch (input.resourceType) {
    case 'AWS::DocDB::DBInstance':
      return this.importDBInstance(input);
    case 'AWS::DocDB::DBCluster':
      return this.importDBCluster(input);
    default:
      return null;
  }
}

export async function importDBInstance(
  this: DocDBProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'DBInstanceIdentifier');
  if (explicit) {
    try {
      const resp = await this.getClient().send(
        new DescribeDBInstancesCommand({ DBInstanceIdentifier: explicit })
      );
      // `definedAttributes` must keep an unassigned endpoint absent, so a still-`creating`
      // instance heals nothing.
      const described = resp.DBInstances?.[0];
      return {
        physicalId: explicit,
        attributes: instanceAttributes(described),
      };
    } catch (err) {
      if ((err as { name?: string }).name === 'DBInstanceNotFoundFault') return null;
      throw err;
    }
  }
  return null;
}

export async function importDBCluster(
  this: DocDBProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'DBClusterIdentifier');
  if (explicit) {
    try {
      const resp = await this.getClient().send(
        new DescribeDBClustersCommand({ DBClusterIdentifier: explicit })
      );
      return { physicalId: explicit, attributes: clusterAttributes(resp.DBClusters?.[0]) };
    } catch (err) {
      if ((err as { name?: string }).name === 'DBClusterNotFoundFault') return null;
      throw err;
    }
  }
  return null;
}
