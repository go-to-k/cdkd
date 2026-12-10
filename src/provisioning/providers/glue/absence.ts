/**
 * go-to-k/cdkd#7977: `readResourceAbsence` for the name-keyed Glue types
 * (Workflow, Crawler, Job, SecurityConfiguration, Trigger), installed through
 * each type's method object. Database, Table and Connection are not read: their
 * physical id omits the `CatalogId` the read would need, and an id-only read of
 * the caller's default catalog misses a resource in another catalog.
 */
import {
  GetCrawlerCommand,
  GetJobCommand,
  GetSecurityConfigurationCommand,
  GetTriggerCommand,
  GetWorkflowCommand,
  type GlueClient,
} from '@aws-sdk/client-glue';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';

type NameRead = (client: GlueClient, name: string) => Promise<string | undefined>;

/**
 * A `readResourceAbsence` for `type`, whose physical id is the bare name:
 * `read` returns the name of the item `Get*` answered with, and Glue's
 * `EntityNotFoundException` for that name is the only "absent".
 */
function nameKeyedAbsence(type: string, read: NameRead) {
  return function readResourceAbsence(
    this: { getClient(): GlueClient },
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== type || !physicalId || physicalId.startsWith('arn:')) {
      return Promise.resolve(undefined);
    }
    const client = this.getClient();
    return readAbsenceInRegion(
      client,
      context.expectedRegion,
      async () => ((await read(client, physicalId)) === physicalId ? false : undefined),
      (error) => errorNamed(error, 'EntityNotFoundException')
    );
  };
}

export const workflowReadResourceAbsence = nameKeyedAbsence(
  'AWS::Glue::Workflow',
  async (client, name) =>
    (await client.send(new GetWorkflowCommand({ Name: name, IncludeGraph: false }))).Workflow?.Name
);
export const crawlerReadResourceAbsence = nameKeyedAbsence(
  'AWS::Glue::Crawler',
  async (client, name) => (await client.send(new GetCrawlerCommand({ Name: name }))).Crawler?.Name
);
export const jobReadResourceAbsence = nameKeyedAbsence(
  'AWS::Glue::Job',
  async (client, name) => (await client.send(new GetJobCommand({ JobName: name }))).Job?.Name
);
export const securityConfigurationReadResourceAbsence = nameKeyedAbsence(
  'AWS::Glue::SecurityConfiguration',
  async (client, name) =>
    (await client.send(new GetSecurityConfigurationCommand({ Name: name }))).SecurityConfiguration
      ?.Name
);
// A trigger in `DELETING` is still returned, so it reads as present (`false`).
export const triggerReadResourceAbsence = nameKeyedAbsence(
  'AWS::Glue::Trigger',
  async (client, name) => (await client.send(new GetTriggerCommand({ Name: name }))).Trigger?.Name
);
