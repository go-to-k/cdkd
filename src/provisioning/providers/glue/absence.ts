/**
 * Database, Table and Connection are not read: their physical id omits the CatalogId the read
 * needs.
 */
import {
  GetCrawlerCommand,
  GetJobCommand,
  GetSecurityConfigurationCommand,
  GetTriggerCommand,
  GetWorkflowCommand,
  type GlueClient,
} from '@aws-sdk/client-glue';
import type { ResourceNotFound } from '../../../types/resource.js';
import { readCopyIdentityInRegion } from '../../recreated-copy-identity.js';
import { identityTimestamp } from '../../../deployment/recorded-identity-attributes.js';
import { refuseExistingOutsideStack } from '../../foreign-create-holder.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';

type NameRead = (client: GlueClient, name: string) => Promise<string | undefined>;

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
const readJobName: NameRead = async (client, name) =>
  (await client.send(new GetJobCommand({ JobName: name }))).Job?.Name;
export const jobReadResourceAbsence = nameKeyedAbsence('AWS::Glue::Job', readJobName);
export const securityConfigurationReadResourceAbsence = nameKeyedAbsence(
  'AWS::Glue::SecurityConfiguration',
  async (client, name) =>
    (await client.send(new GetSecurityConfigurationCommand({ Name: name }))).SecurityConfiguration
      ?.Name
);
export function securityConfigurationCopyIdentity(
  this: { getClient(): GlueClient },
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string; signal?: AbortSignal }
): Promise<string | ResourceNotFound | undefined> {
  if (
    resourceType !== 'AWS::Glue::SecurityConfiguration' ||
    !physicalId ||
    physicalId.startsWith('arn:')
  ) {
    return Promise.resolve(undefined);
  }
  const client = this.getClient();
  return readCopyIdentityInRegion(
    client,
    context,
    async (options) => {
      const found = (
        await client.send(new GetSecurityConfigurationCommand({ Name: physicalId }), options)
      ).SecurityConfiguration;
      return found?.Name === physicalId ? identityTimestamp(found.CreatedTimeStamp) : undefined;
    },
    (error) => errorNamed(error, 'EntityNotFoundException')
  );
}
const readTriggerName: NameRead = async (client, name) =>
  (await client.send(new GetTriggerCommand({ Name: name }))).Trigger?.Name;
export const triggerReadResourceAbsence = nameKeyedAbsence('AWS::Glue::Trigger', readTriggerName);

/** Glue answers an identical create of a job or trigger that exists with success. */
export async function refuseGlueNameOutsideStack(
  provider: { getClient(): GlueClient; logger: { warn(message: string): void } },
  input: {
    logicalId: string;
    resourceType: 'AWS::Glue::Job' | 'AWS::Glue::Trigger';
    name: string;
    replayingState: boolean;
    maskSecrets: MaskerFn;
  }
): Promise<void> {
  const { name, resourceType } = input;
  const [read, noun, readAction]: [NameRead, string, string] =
    resourceType === 'AWS::Glue::Job'
      ? [readJobName, 'job', 'glue:GetJob']
      : [readTriggerName, 'trigger', 'glue:GetTrigger'];
  await refuseExistingOutsideStack({
    ...input,
    logger: provider.logger,
    physicalId: name,
    what: `the Glue ${noun} ${name}`,
    readAction,
    find: async () => {
      try {
        return await read(provider.getClient(), name);
      } catch (error) {
        if (errorNamed(error, 'EntityNotFoundException')) return undefined;
        throw error;
      }
    },
  });
}
