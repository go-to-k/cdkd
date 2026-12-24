/** Tags are left out: fetchGlueTags swallows a GetTags failure into []. */

const DATABASE_KEYS = ['DatabaseInput', 'DatabaseName'] as const;
const TABLE_KEYS = ['DatabaseName', 'TableInput'] as const;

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
  'Tags',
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
  'Tags',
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
  'Tags',
  'Targets',
] as const;

// CatalogId is left out: it is carried from the template, not read.
export const CONNECTION_KEYS = ['ConnectionInput', 'Tags'] as const;

export const TRIGGER_KEYS = [
  'Actions',
  'Description',
  'EventBatchingCondition',
  'Name',
  'Predicate',
  'Schedule',
  'Tags',
  'Type',
  'WorkflowName',
] as const;
