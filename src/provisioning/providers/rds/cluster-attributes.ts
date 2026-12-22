import type { DBCluster } from '@aws-sdk/client-rds';
import { definedAttributes, stringifyIfAssigned } from '../../attribute-map.js';
import { EXPRESS_WRITER_RESOURCE_ID_KEY } from './express-writer.js';

export interface DbClusterAttributeExtras {
  readonly port?: number | undefined;
  readonly expressWriterId?: string | undefined;
}

/** `attributes` replaces the record on update, so every writer of it must build it here. */
export function dbClusterAttributes(
  cluster: DBCluster | undefined,
  extras: DbClusterAttributeExtras = {}
): Record<string, unknown> {
  return definedAttributes({
    'Endpoint.Address': cluster?.Endpoint,
    'Endpoint.Port': stringifyIfAssigned(
      cluster !== undefined && extras.port !== undefined ? extras.port : cluster?.Port
    ),
    'ReadEndpoint.Address': cluster?.ReaderEndpoint,
    Arn: cluster?.DBClusterArn,
    DBClusterResourceId: cluster?.DbClusterResourceId,
    StorageEncryptionType: cluster?.StorageEncryptionType,
    StorageThroughput: cluster?.StorageThroughput,
    'MasterUserSecret.SecretArn': cluster?.MasterUserSecret?.SecretArn,
    [EXPRESS_WRITER_RESOURCE_ID_KEY]: extras.expressWriterId,
  });
}
