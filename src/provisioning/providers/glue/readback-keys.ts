/**
 * go-to-k/cdkd#8234: the top-level keys each Glue provider's `readCurrentState`
 * reports whenever set (see `ResourceProvider.getDriftReadbackKeys`). Tags are
 * left out: `fetchGlueTags` swallows a `GetTags` failure into `[]`.
 */

const DATABASE_KEYS = ['DatabaseInput', 'DatabaseName'] as const;
const TABLE_KEYS = ['DatabaseName', 'TableInput'] as const;

/** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
export function glueDatabaseTableReadbackKeys(resourceType: string): readonly string[] {
  switch (resourceType) {
    case 'AWS::Glue::Database':
      return DATABASE_KEYS;
    case 'AWS::Glue::Table':
      return TABLE_KEYS;
    default:
      return [];
  }
}

export const WORKFLOW_KEYS = [
  'DefaultRunProperties',
  'Description',
  'MaxConcurrentRuns',
  'Name',
] as const;

export const SECURITY_CONFIGURATION_KEYS = ['EncryptionConfiguration', 'Name'] as const;

export const JOB_KEYS = [
  'AllocatedCapacity',
  'Command',
  'Connections',
  'DefaultArguments',
  'Description',
  'ExecutionClass',
  'ExecutionProperty',
  'GlueVersion',
  'JobMode',
  'JobRunQueuingEnabled',
  'LogUri',
  'MaintenanceWindow',
  'MaxCapacity',
  'MaxRetries',
  'Name',
  'NonOverridableArguments',
  'NotificationProperty',
  'NumberOfWorkers',
  'Role',
  'SecurityConfiguration',
  'Timeout',
  'WorkerType',
] as const;

export const CRAWLER_KEYS = [
  'Classifiers',
  'Configuration',
  'CrawlerSecurityConfiguration',
  'DatabaseName',
  'Description',
  'LakeFormationConfiguration',
  'Name',
  'RecrawlPolicy',
  'Role',
  'SchemaChangePolicy',
  'Schedule',
  'TablePrefix',
  'Targets',
] as const;

// `CatalogId` is carried from the template, not read, so it is not declared.
export const CONNECTION_KEYS = ['ConnectionInput'] as const;

export const TRIGGER_KEYS = [
  'Actions',
  'Description',
  'EventBatchingCondition',
  'Name',
  'Predicate',
  'Schedule',
  'Type',
  'WorkflowName',
] as const;
