import type { DBCluster, DBInstance } from '@aws-sdk/client-rds';
import type { RDSProvider } from '../rds-provider.js';
import {
  waitForMemberAfterClusterChange,
  requireClusterWhileWaiting,
  waitForClusterPortApplied,
  waitForSecurityGroupsApplied,
  waitForClusterState,
  waitForClusterAvailable,
  waitForClusterDeleted,
  rebootForPendingParameterGroup,
  waitForInstanceState,
  waitForInstanceAvailable,
  waitForInstanceDeleted,
} from './waits.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';

/**
 * Codegen scripts require the property literals in rds-provider.ts, and clients and `sleep` as own
 * members of RDSProvider.
 */
export class RDSProviderBase {
  waitForMemberAfterClusterChange(
    this: RDSProvider,
    dbInstanceIdentifier: string,
    clusterLogicalId: string,
    transitional: ReadonlySet<string>,
    change: string,
    maxWaitMs = sdkWaitCapMs('AWS::RDS::DBInstance', 1_800_000)
  ): Promise<void> {
    return waitForMemberAfterClusterChange.call(
      this,
      dbInstanceIdentifier,
      clusterLogicalId,
      transitional,
      change,
      maxWaitMs
    );
  }
  requireClusterWhileWaiting(
    this: RDSProvider,
    cluster: DBCluster | undefined,
    logicalId: string,
    change: string
  ): DBCluster {
    return requireClusterWhileWaiting.call(this, cluster, logicalId, change);
  }
  waitForClusterPortApplied(
    this: RDSProvider,
    dbClusterIdentifier: string,
    logicalId: string,
    port: number,
    maxWaitMs = sdkWaitCapMs('AWS::RDS::DBCluster', 1_800_000)
  ): Promise<void> {
    return waitForClusterPortApplied.call(this, dbClusterIdentifier, logicalId, port, maxWaitMs);
  }
  waitForSecurityGroupsApplied(
    this: RDSProvider,
    dbClusterIdentifier: string,
    logicalId: string,
    expected: readonly string[],
    maxWaitMs = sdkWaitCapMs('AWS::RDS::DBCluster', 1_800_000)
  ): Promise<void> {
    return waitForSecurityGroupsApplied.call(
      this,
      dbClusterIdentifier,
      logicalId,
      expected,
      maxWaitMs
    );
  }
  waitForClusterState(
    this: RDSProvider,
    logicalId: string,
    dbClusterIdentifier: string,
    done: (cluster: DBCluster) => boolean,
    change: string,
    unboundedMaxWaitMs = sdkWaitCapMs('AWS::RDS::DBCluster', 1_800_000)
  ): Promise<void> {
    return waitForClusterState.call(
      this,
      logicalId,
      dbClusterIdentifier,
      done,
      change,
      unboundedMaxWaitMs
    );
  }
  waitForClusterAvailable(
    this: RDSProvider,
    logicalId: string,
    dbClusterIdentifier: string,
    maxWaitMs = sdkWaitCapMs('AWS::RDS::DBCluster', 1_800_000),
    doing = 'being created',
    signal?: AbortSignal
  ): Promise<void> {
    return waitForClusterAvailable.call(
      this,
      logicalId,
      dbClusterIdentifier,
      maxWaitMs,
      doing,
      signal
    );
  }
  waitForClusterDeleted(
    this: RDSProvider,
    logicalId: string,
    dbClusterIdentifier: string,
    maxWaitMs = sdkWaitCapMs('AWS::RDS::DBCluster', 1_800_000)
  ): Promise<void> {
    return waitForClusterDeleted.call(this, logicalId, dbClusterIdentifier, maxWaitMs);
  }
  rebootForPendingParameterGroup(
    this: RDSProvider,
    logicalId: string,
    physicalId: string,
    sentGroup: string | undefined,
    caRotationRestarts: boolean,
    acceptStorageOptimization: boolean
  ): Promise<DBInstance> {
    return rebootForPendingParameterGroup.call(
      this,
      logicalId,
      physicalId,
      sentGroup,
      caRotationRestarts,
      acceptStorageOptimization
    );
  }
  waitForInstanceState(
    this: RDSProvider,
    logicalId: string,
    dbInstanceIdentifier: string,
    done: (instance: DBInstance) => boolean,
    change: string,
    signal?: AbortSignal
  ): Promise<DBInstance> {
    return waitForInstanceState.call(this, logicalId, dbInstanceIdentifier, done, change, signal);
  }
  waitForInstanceAvailable(
    this: RDSProvider,
    logicalId: string,
    dbInstanceIdentifier: string,
    maxWaitMs = sdkWaitCapMs('AWS::RDS::DBInstance', 1_800_000),
    doing = 'being created',
    signal?: AbortSignal
  ): Promise<void> {
    return waitForInstanceAvailable.call(
      this,
      logicalId,
      dbInstanceIdentifier,
      maxWaitMs,
      doing,
      signal
    );
  }
  waitForInstanceDeleted(
    this: RDSProvider,
    logicalId: string,
    dbInstanceIdentifier: string,
    maxWaitMs = sdkWaitCapMs('AWS::RDS::DBInstance', 1_800_000)
  ): Promise<void> {
    return waitForInstanceDeleted.call(this, logicalId, dbInstanceIdentifier, maxWaitMs);
  }
}
