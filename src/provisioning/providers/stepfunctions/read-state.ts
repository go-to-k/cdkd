import type { StepFunctionsProvider } from '../stepfunctions-provider.js';
import { identityTimestamp } from '../../../deployment/recorded-identity-attributes.js';
import {
  DescribeStateMachineCommand,
  ListTagsForResourceCommand,
  StateMachineDoesNotExist,
  type EncryptionConfiguration,
  type LoggingConfiguration,
  type TracingConfiguration,
} from '@aws-sdk/client-sfn';
import { definedAttributes } from '../../attribute-map.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { stateMachineRevisionId } from './shared.js';

/** What the read spells for a state machine with tracing off, the value a removal leaves. */
export const UNSET_TRACING: Readonly<{ Enabled: boolean }> = Object.freeze({ Enabled: false });
export async function readCurrentState(
  this: StepFunctionsProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let resp: {
    name?: string;
    roleArn?: string;
    type?: string;
    definition?: string;
    loggingConfiguration?: LoggingConfiguration;
    tracingConfiguration?: TracingConfiguration;
    encryptionConfiguration?: EncryptionConfiguration;
  };
  try {
    resp = (await this.getClient().send(
      new DescribeStateMachineCommand({ stateMachineArn: physicalId })
    )) as unknown as typeof resp;
  } catch (err) {
    if (err instanceof StateMachineDoesNotExist) return RESOURCE_NOT_FOUND;
    throw err;
  }

  const result: Record<string, unknown> = {};
  if (resp.name !== undefined) result['StateMachineName'] = resp.name;
  if (resp.roleArn !== undefined) result['RoleArn'] = resp.roleArn;
  if (resp.type !== undefined) result['StateMachineType'] = resp.type;
  if (resp.definition !== undefined) {
    try {
      result['Definition'] = JSON.parse(resp.definition) as unknown;
    } catch {
      result['Definition'] = resp.definition;
    }
  }
  {
    const lc: Record<string, unknown> = {};
    if (resp.loggingConfiguration?.level !== undefined) {
      lc['Level'] = resp.loggingConfiguration.level;
    }
    if (resp.loggingConfiguration?.includeExecutionData !== undefined) {
      lc['IncludeExecutionData'] = resp.loggingConfiguration.includeExecutionData;
    }
    if (resp.loggingConfiguration?.destinations) {
      lc['Destinations'] = resp.loggingConfiguration.destinations.map((d) => {
        const inner: Record<string, unknown> = {};
        if (d.cloudWatchLogsLogGroup?.logGroupArn) {
          inner['CloudWatchLogsLogGroup'] = {
            LogGroupArn: d.cloudWatchLogsLogGroup.logGroupArn,
          };
        }
        return inner;
      });
    }
    result['LoggingConfiguration'] = lc;
  }
  result['TracingConfiguration'] =
    resp.tracingConfiguration?.enabled == null
      ? { ...UNSET_TRACING }
      : { Enabled: resp.tracingConfiguration.enabled };
  {
    const ec: Record<string, unknown> = {};
    if (resp.encryptionConfiguration?.type !== undefined) {
      ec['Type'] = resp.encryptionConfiguration.type;
    }
    if (resp.encryptionConfiguration?.kmsKeyId !== undefined) {
      ec['KmsKeyId'] = resp.encryptionConfiguration.kmsKeyId;
    }
    if (resp.encryptionConfiguration?.kmsDataKeyReusePeriodSeconds !== undefined) {
      ec['KmsDataKeyReusePeriodSeconds'] =
        resp.encryptionConfiguration.kmsDataKeyReusePeriodSeconds;
    }
    result['EncryptionConfiguration'] = ec;
  }

  try {
    const tagsResp = await this.getClient().send(
      new ListTagsForResourceCommand({ resourceArn: physicalId })
    );
    const tags = normalizeAwsTagsToCfn(tagsResp.tags);
    result['Tags'] = tags;
  } catch (err) {
    if (!(err instanceof StateMachineDoesNotExist)) throw err;
  }

  return result;
}

export async function importImpl(
  this: StepFunctionsProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      const resp = await this.getClient().send(
        new DescribeStateMachineCommand({ stateMachineArn: input.knownPhysicalId })
      );
      if (resp.status === 'DELETING') return null;
      return {
        physicalId: input.knownPhysicalId,
        attributes: definedAttributes({
          Arn: input.knownPhysicalId,
          Name: resp.name,
          StateMachineRevisionId: stateMachineRevisionId(resp),
          CreationDate: identityTimestamp(resp.creationDate),
        }),
      };
    } catch (err) {
      if (err instanceof StateMachineDoesNotExist) return null;
      throw err;
    }
  }

  // AWS rejects `aws:` tag writes, so an `aws:cdk:path` tag lookup can never match.
  return null;
}
