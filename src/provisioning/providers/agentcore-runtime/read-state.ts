import type { AgentCoreRuntimeProvider } from '../agentcore-runtime-provider.js';
import {
  GetAgentRuntimeCommand,
  ListTagsForResourceCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { camelToPascalCaseKeys } from '../agentcore-case-convert.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { SDK_MAP_KEYS, isUserTagKey } from './shared.js';

export async function readCurrentState(
  this: AgentCoreRuntimeProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let resp;
  try {
    resp = await this.client.send(new GetAgentRuntimeCommand({ agentRuntimeId: physicalId }));
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }

  const result: Record<string, unknown> = {};

  if (resp.agentRuntimeName !== undefined) {
    result['AgentRuntimeName'] = resp.agentRuntimeName;
  }
  if (resp.roleArn !== undefined) result['RoleArn'] = resp.roleArn;
  if (resp.agentRuntimeArtifact !== undefined) {
    result['AgentRuntimeArtifact'] = camelToPascalCaseKeys(resp.agentRuntimeArtifact, SDK_MAP_KEYS);
  }
  if (resp.networkConfiguration !== undefined) {
    result['NetworkConfiguration'] = camelToPascalCaseKeys(resp.networkConfiguration, SDK_MAP_KEYS);
  }
  result['Description'] = resp.description ?? '';
  if (resp.authorizerConfiguration !== undefined) {
    result['AuthorizerConfiguration'] = camelToPascalCaseKeys(
      resp.authorizerConfiguration,
      SDK_MAP_KEYS
    );
  }
  if (resp.protocolConfiguration !== undefined) {
    // CFn declares ProtocolConfiguration as a string; the SDK returns `{serverProtocol}`.
    const proto = resp.protocolConfiguration as unknown as Record<string, unknown>;
    const keys = Object.keys(proto);
    if (
      keys.length === 1 &&
      keys[0] === 'serverProtocol' &&
      typeof proto['serverProtocol'] === 'string'
    ) {
      result['ProtocolConfiguration'] = proto['serverProtocol'];
    } else {
      result['ProtocolConfiguration'] = camelToPascalCaseKeys(
        resp.protocolConfiguration,
        SDK_MAP_KEYS
      );
    }
  }
  if (resp.lifecycleConfiguration !== undefined) {
    result['LifecycleConfiguration'] = camelToPascalCaseKeys(
      resp.lifecycleConfiguration,
      SDK_MAP_KEYS
    );
  }
  if (resp.environmentVariables !== undefined) {
    result['EnvironmentVariables'] = resp.environmentVariables;
  }
  // `writeSharedRuntimeMembers` must keep these placeholders off the wire. Drift skips an
  // undeclared empty one unless `UNDECLARED_EMPTY_COMPARED_KEYS` lists it.
  result['RequestHeaderConfiguration'] =
    resp.requestHeaderConfiguration !== undefined
      ? camelToPascalCaseKeys(resp.requestHeaderConfiguration, SDK_MAP_KEYS)
      : {};
  result['FilesystemConfigurations'] =
    resp.filesystemConfigurations !== undefined
      ? camelToPascalCaseKeys(resp.filesystemConfigurations, SDK_MAP_KEYS)
      : [];
  result['CapacityProviderConfiguration'] =
    resp.capacityProviderConfiguration !== undefined
      ? camelToPascalCaseKeys(resp.capacityProviderConfiguration, SDK_MAP_KEYS)
      : {};
  result['PlatformVersion'] = resp.platformVersion ?? '';
  result['HooksConfiguration'] =
    resp.hooksConfiguration !== undefined
      ? camelToPascalCaseKeys(resp.hooksConfiguration, SDK_MAP_KEYS)
      : {};
  result['ResourceConfigurations'] =
    resp.resourceConfigurations !== undefined
      ? camelToPascalCaseKeys(resp.resourceConfigurations, SDK_MAP_KEYS)
      : [];
  result['CpuConfigurations'] =
    resp.cpuConfigurations !== undefined
      ? camelToPascalCaseKeys(resp.cpuConfigurations, SDK_MAP_KEYS)
      : [];
  result['WorkloadIdentityTemplateArn'] = resp.workloadIdentityTemplateArn ?? '';

  // Only a gone runtime may omit Tags; other failures throw so drift reports the resource as not
  // compared.
  if (resp.agentRuntimeArn) {
    try {
      const tagsResp = await this.client.send(
        new ListTagsForResourceCommand({ resourceArn: resp.agentRuntimeArn })
      );
      result['Tags'] = Object.fromEntries(
        Object.entries(tagsResp.tags ?? {}).filter(([k]) => isUserTagKey(k))
      );
    } catch (err) {
      if (!(err instanceof ResourceNotFoundException)) throw err;
      this.logger.debug(
        safeMsg`Failed to read tags for runtime ${physicalId}: ${describeAwsFailure(err).detail}`
      );
    }
  }

  return result;
}

export async function importImpl(
  this: AgentCoreRuntimeProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (!input.knownPhysicalId) {
    return null;
  }

  const physicalId = input.knownPhysicalId;
  try {
    const resp = await this.client.send(new GetAgentRuntimeCommand({ agentRuntimeId: physicalId }));
    return {
      physicalId,
      attributes: this.buildAttributes(resp, resp.agentRuntimeName),
    };
  } catch (err) {
    this.logger.debug(
      `Could not enrich imported BedrockAgentCore Runtime ${physicalId} attributes ` +
        `(${describeAwsFailure(err).detail}); ` +
        `recording AgentRuntimeId only (Fn::GetAtt resolves live via getAttribute)`
    );
    return {
      physicalId,
      attributes: { AgentRuntimeId: physicalId },
    };
  }
}
