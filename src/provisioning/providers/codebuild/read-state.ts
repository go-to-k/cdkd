import { BatchGetProjectsCommand, ResourceNotFoundException } from '@aws-sdk/client-codebuild';
import { readCopyIdentityInRegion } from '../../recreated-copy-identity.js';
import { identityTimestamp } from '../../../deployment/recorded-identity-attributes.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../../import-helpers.js';
import {
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  type ReadCurrentStateContext,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import type { CodeBuildProvider } from '../codebuild-provider.js';
import {
  type MemberRead,
  settleDeclaredMember,
  warnUnsettledMember,
} from '../../settle-after-own-write.js';
import { readAbsenceInRegion } from '../../resource-absence.js';
import { cfnRegistryCredential, cfnSourceAuth, cfnTriggers } from './readback-members.js';

export async function readCurrentState(
  this: CodeBuildProvider,
  physicalId: string,
  logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const read = await readProject.call(this, physicalId);
  const declared = context?.afterOwnWrite === true ? properties?.['Visibility'] : undefined;
  if (typeof declared !== 'string' || declared === '' || read === RESOURCE_NOT_FOUND) return read;
  // Visibility is set by a separate call, so the read right after cdkd's write can still show the
  // old value.
  const asMember = (
    answer: Record<string, unknown> | ResourceNotFound
  ): MemberRead<Record<string, unknown>> =>
    answer === RESOURCE_NOT_FOUND ? 'failed' : { value: answer };
  const settled = await settleDeclaredMember(
    asMember(read),
    async () => asMember(await readProject.call(this, physicalId)),
    (project) => project['Visibility'] === declared,
    read,
    this.ownWriteRereadDelaysMs,
    () => warnUnsettledMember(this.logger, logicalId, 'AWS::CodeBuild::Project', 'Visibility')
  );
  return typeof settled === 'object' ? settled.value : read;
}

async function readProject(
  this: CodeBuildProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound> {
  let project;
  try {
    const resp = await this.getClient().send(new BatchGetProjectsCommand({ names: [physicalId] }));
    project = resp.projects?.[0];
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!project) return RESOURCE_NOT_FOUND;

  // Always-returned keys get placeholders so console-side adds drift; set-only keys are
  // emit-when-present to avoid phantom drift.
  const result: Record<string, unknown> = {};
  if (project.name !== undefined) result['Name'] = project.name;
  result['Description'] = project.description ?? '';
  result['ServiceRole'] = project.serviceRole ?? '';
  if (project.timeoutInMinutes !== undefined) {
    result['TimeoutInMinutes'] = project.timeoutInMinutes;
  }
  if (project.queuedTimeoutInMinutes !== undefined) {
    result['QueuedTimeoutInMinutes'] = project.queuedTimeoutInMinutes;
  }
  result['EncryptionKey'] = project.encryptionKey ?? '';
  if (project.concurrentBuildLimit !== undefined) {
    result['ConcurrentBuildLimit'] = project.concurrentBuildLimit;
  }
  if (project.autoRetryLimit !== undefined) {
    result['AutoRetryLimit'] = project.autoRetryLimit;
  }
  result['BadgeEnabled'] = project.badge?.badgeEnabled ?? false;
  result['SourceVersion'] = project.sourceVersion ?? '';

  {
    const src: Record<string, unknown> = {};
    if (project.source?.type !== undefined) src['Type'] = project.source.type;
    if (project.source?.location !== undefined) src['Location'] = project.source.location;
    if (project.source?.buildspec !== undefined) src['BuildSpec'] = project.source.buildspec;
    if (project.source?.gitCloneDepth !== undefined) {
      src['GitCloneDepth'] = project.source.gitCloneDepth;
    }
    if (project.source?.insecureSsl !== undefined) src['InsecureSsl'] = project.source.insecureSsl;
    if (project.source?.reportBuildStatus !== undefined) {
      src['ReportBuildStatus'] = project.source.reportBuildStatus;
    }
    if (project.source?.sourceIdentifier !== undefined) {
      src['SourceIdentifier'] = project.source.sourceIdentifier;
    }
    if (project.source?.gitSubmodulesConfig !== undefined) {
      src['GitSubmodulesConfig'] = {
        FetchSubmodules: project.source.gitSubmodulesConfig.fetchSubmodules,
      };
    }
    if (project.source?.buildStatusConfig !== undefined) {
      const bsc: Record<string, unknown> = {};
      if (project.source.buildStatusConfig.context !== undefined) {
        bsc['Context'] = project.source.buildStatusConfig.context;
      }
      if (project.source.buildStatusConfig.targetUrl !== undefined) {
        bsc['TargetUrl'] = project.source.buildStatusConfig.targetUrl;
      }
      src['BuildStatusConfig'] = bsc;
    }
    const auth = cfnSourceAuth(project.source?.auth);
    if (auth !== undefined) src['Auth'] = auth;
    result['Source'] = src;
  }

  {
    const art: Record<string, unknown> = {};
    if (project.artifacts?.type !== undefined) art['Type'] = project.artifacts.type;
    if (project.artifacts?.location !== undefined) art['Location'] = project.artifacts.location;
    if (project.artifacts?.path !== undefined) art['Path'] = project.artifacts.path;
    if (project.artifacts?.name !== undefined) art['Name'] = project.artifacts.name;
    if (project.artifacts?.namespaceType !== undefined) {
      art['NamespaceType'] = project.artifacts.namespaceType;
    }
    if (project.artifacts?.packaging !== undefined) art['Packaging'] = project.artifacts.packaging;
    if (project.artifacts?.encryptionDisabled !== undefined) {
      art['EncryptionDisabled'] = project.artifacts.encryptionDisabled;
    }
    if (project.artifacts?.overrideArtifactName !== undefined) {
      art['OverrideArtifactName'] = project.artifacts.overrideArtifactName;
    }
    if (project.artifacts?.artifactIdentifier !== undefined) {
      art['ArtifactIdentifier'] = project.artifacts.artifactIdentifier;
    }
    result['Artifacts'] = art;
  }

  {
    const env: Record<string, unknown> = {};
    if (project.environment?.type !== undefined) env['Type'] = project.environment.type;
    if (project.environment?.image !== undefined) env['Image'] = project.environment.image;
    if (project.environment?.computeType !== undefined) {
      env['ComputeType'] = project.environment.computeType;
    }
    if (project.environment?.privilegedMode !== undefined) {
      env['PrivilegedMode'] = project.environment.privilegedMode;
    }
    if (project.environment?.imagePullCredentialsType !== undefined) {
      env['ImagePullCredentialsType'] = project.environment.imagePullCredentialsType;
    }
    if (project.environment?.certificate !== undefined) {
      env['Certificate'] = project.environment.certificate;
    }
    if (project.environment?.hostKernel !== undefined) {
      env['HostKernel'] = project.environment.hostKernel;
    }
    if (project.environment?.fleet !== undefined) {
      const fleet: Record<string, unknown> = {};
      if (project.environment.fleet.fleetArn !== undefined) {
        fleet['FleetArn'] = project.environment.fleet.fleetArn;
      }
      env['Fleet'] = fleet;
    }
    if (project.environment?.dockerServer !== undefined) {
      const ds: Record<string, unknown> = {};
      if (project.environment.dockerServer.computeType !== undefined) {
        ds['ComputeType'] = project.environment.dockerServer.computeType;
      }
      if (project.environment.dockerServer.securityGroupIds !== undefined) {
        ds['SecurityGroupIds'] = project.environment.dockerServer.securityGroupIds;
      }
      env['DockerServer'] = ds;
    }
    const registryCredential = cfnRegistryCredential(project.environment?.registryCredential);
    if (registryCredential !== undefined) env['RegistryCredential'] = registryCredential;
    env['EnvironmentVariables'] = (project.environment?.environmentVariables ?? []).map((ev) => {
      const out: Record<string, unknown> = {};
      if (ev.name !== undefined) out['Name'] = ev.name;
      if (ev.value !== undefined) out['Value'] = ev.value;
      if (ev.type !== undefined) out['Type'] = ev.type;
      return out;
    });
    result['Environment'] = env;
  }

  {
    const logs: Record<string, unknown> = {};
    const cw: Record<string, unknown> = {
      Status: project.logsConfig?.cloudWatchLogs?.status ?? 'ENABLED',
    };
    if (project.logsConfig?.cloudWatchLogs?.groupName !== undefined) {
      cw['GroupName'] = project.logsConfig.cloudWatchLogs.groupName;
    }
    if (project.logsConfig?.cloudWatchLogs?.streamName !== undefined) {
      cw['StreamName'] = project.logsConfig.cloudWatchLogs.streamName;
    }
    logs['CloudWatchLogs'] = cw;
    const s3: Record<string, unknown> = {
      Status: project.logsConfig?.s3Logs?.status ?? 'DISABLED',
    };
    if (project.logsConfig?.s3Logs?.location !== undefined) {
      s3['Location'] = project.logsConfig.s3Logs.location;
    }
    if (project.logsConfig?.s3Logs?.encryptionDisabled !== undefined) {
      s3['EncryptionDisabled'] = project.logsConfig.s3Logs.encryptionDisabled;
    }
    if (project.logsConfig?.s3Logs?.bucketOwnerAccess !== undefined) {
      s3['BucketOwnerAccess'] = project.logsConfig.s3Logs.bucketOwnerAccess;
    }
    logs['S3Logs'] = s3;
    result['LogsConfig'] = logs;
  }

  if (project.vpcConfig?.vpcId !== undefined) {
    const vpc: Record<string, unknown> = { VpcId: project.vpcConfig.vpcId };
    vpc['Subnets'] = project.vpcConfig.subnets ?? [];
    vpc['SecurityGroupIds'] = project.vpcConfig.securityGroupIds ?? [];
    result['VpcConfig'] = vpc;
  } else {
    result['VpcConfig'] = {};
  }

  {
    const cache: Record<string, unknown> = {
      Type: project.cache?.type ?? 'NO_CACHE',
    };
    if (project.cache?.location !== undefined) cache['Location'] = project.cache.location;
    if (project.cache?.modes !== undefined) cache['Modes'] = project.cache.modes;
    if (project.cache?.cacheNamespace !== undefined) {
      cache['CacheNamespace'] = project.cache.cacheNamespace;
    }
    result['Cache'] = cache;
  }

  result['SecondarySources'] = (project.secondarySources ?? []).map((s) => {
    const out: Record<string, unknown> = {};
    if (s.type !== undefined) out['Type'] = s.type;
    if (s.location !== undefined) out['Location'] = s.location;
    if (s.buildspec !== undefined) out['BuildSpec'] = s.buildspec;
    if (s.gitCloneDepth !== undefined) out['GitCloneDepth'] = s.gitCloneDepth;
    if (s.insecureSsl !== undefined) out['InsecureSsl'] = s.insecureSsl;
    if (s.reportBuildStatus !== undefined) out['ReportBuildStatus'] = s.reportBuildStatus;
    if (s.sourceIdentifier !== undefined) out['SourceIdentifier'] = s.sourceIdentifier;
    if (s.gitSubmodulesConfig !== undefined) {
      out['GitSubmodulesConfig'] = {
        FetchSubmodules: s.gitSubmodulesConfig.fetchSubmodules,
      };
    }
    if (s.buildStatusConfig !== undefined) {
      const bsc: Record<string, unknown> = {};
      if (s.buildStatusConfig.context !== undefined) bsc['Context'] = s.buildStatusConfig.context;
      if (s.buildStatusConfig.targetUrl !== undefined) {
        bsc['TargetUrl'] = s.buildStatusConfig.targetUrl;
      }
      out['BuildStatusConfig'] = bsc;
    }
    const secondaryAuth = cfnSourceAuth(s.auth);
    if (secondaryAuth !== undefined) out['Auth'] = secondaryAuth;
    return out;
  });

  result['SecondaryArtifacts'] = (project.secondaryArtifacts ?? []).map((a) => {
    const out: Record<string, unknown> = {};
    if (a.type !== undefined) out['Type'] = a.type;
    if (a.location !== undefined) out['Location'] = a.location;
    if (a.path !== undefined) out['Path'] = a.path;
    if (a.name !== undefined) out['Name'] = a.name;
    if (a.namespaceType !== undefined) out['NamespaceType'] = a.namespaceType;
    if (a.packaging !== undefined) out['Packaging'] = a.packaging;
    if (a.encryptionDisabled !== undefined) out['EncryptionDisabled'] = a.encryptionDisabled;
    if (a.overrideArtifactName !== undefined) {
      out['OverrideArtifactName'] = a.overrideArtifactName;
    }
    if (a.artifactIdentifier !== undefined) out['ArtifactIdentifier'] = a.artifactIdentifier;
    return out;
  });

  result['SecondarySourceVersions'] = (project.secondarySourceVersions ?? []).map((v) => {
    const out: Record<string, unknown> = {};
    if (v.sourceIdentifier !== undefined) out['SourceIdentifier'] = v.sourceIdentifier;
    if (v.sourceVersion !== undefined) out['SourceVersion'] = v.sourceVersion;
    return out;
  });

  result['FileSystemLocations'] = (project.fileSystemLocations ?? []).map((f) => {
    const out: Record<string, unknown> = {};
    if (f.type !== undefined) out['Type'] = f.type;
    if (f.location !== undefined) out['Location'] = f.location;
    if (f.mountPoint !== undefined) out['MountPoint'] = f.mountPoint;
    if (f.identifier !== undefined) out['Identifier'] = f.identifier;
    if (f.mountOptions !== undefined) out['MountOptions'] = f.mountOptions;
    return out;
  });

  if (project.buildBatchConfig) {
    const bbc: Record<string, unknown> = {};
    if (project.buildBatchConfig.serviceRole !== undefined) {
      bbc['ServiceRole'] = project.buildBatchConfig.serviceRole;
    }
    if (project.buildBatchConfig.restrictions !== undefined) {
      const r: Record<string, unknown> = {};
      if (project.buildBatchConfig.restrictions.maximumBuildsAllowed !== undefined) {
        r['MaximumBuildsAllowed'] = project.buildBatchConfig.restrictions.maximumBuildsAllowed;
      }
      if (project.buildBatchConfig.restrictions.computeTypesAllowed !== undefined) {
        r['ComputeTypesAllowed'] = project.buildBatchConfig.restrictions.computeTypesAllowed;
      }
      if (project.buildBatchConfig.restrictions.fleetsAllowed !== undefined) {
        r['FleetsAllowed'] = project.buildBatchConfig.restrictions.fleetsAllowed;
      }
      bbc['Restrictions'] = r;
    }
    if (project.buildBatchConfig.timeoutInMins !== undefined) {
      bbc['TimeoutInMins'] = project.buildBatchConfig.timeoutInMins;
    }
    if (project.buildBatchConfig.batchReportMode !== undefined) {
      bbc['BatchReportMode'] = project.buildBatchConfig.batchReportMode;
    }
    if (project.buildBatchConfig.combineArtifacts !== undefined) {
      bbc['CombineArtifacts'] = project.buildBatchConfig.combineArtifacts;
    }
    result['BuildBatchConfig'] = bbc;
  } else {
    result['BuildBatchConfig'] = {};
  }

  result['ResourceAccessRole'] = project.resourceAccessRole ?? '';
  if (project.projectVisibility !== undefined) {
    result['Visibility'] = project.projectVisibility;
  }

  result['Triggers'] = cfnTriggers(project.webhook);

  const tags = normalizeAwsTagsToCfn(project.tags);
  result['Tags'] = tags;

  return result;
}

export async function importImpl(
  this: CodeBuildProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'Name');
  if (explicit) {
    try {
      const resp = await this.getClient().send(new BatchGetProjectsCommand({ names: [explicit] }));
      const project = resp.projects?.[0];
      if (!project?.name) return null;
      // `cdkd drift` needs the ARN to tell the project's own account in `EncryptionKey`.
      return {
        physicalId: explicit,
        attributes: project.arn === undefined ? {} : { Arn: project.arn },
      };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes.
  return null;
}

export function readResourceAbsence(
  this: CodeBuildProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<boolean | undefined> {
  if (resourceType !== 'AWS::CodeBuild::Project' || !physicalId || physicalId.startsWith('arn:')) {
    return Promise.resolve(undefined);
  }
  const client = this.getClient();
  return readAbsenceInRegion(
    client,
    context.expectedRegion,
    async () => {
      const resp = await client.send(new BatchGetProjectsCommand({ names: [physicalId] }));
      const projects = resp.projects ?? [];
      if (projects.length === 0) return resp.projectsNotFound?.includes(physicalId) || undefined;
      return projects.length === 1 && projects[0]?.name === physicalId ? false : undefined;
    },
    () => false
  );
}

export function recreatedCopyIdentity(
  this: CodeBuildProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string; signal?: AbortSignal }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::CodeBuild::Project' || !physicalId || physicalId.startsWith('arn:')) {
    return Promise.resolve(undefined);
  }
  const client = this.getClient();
  return readCopyIdentityInRegion(
    client,
    context,
    async (options) => {
      const resp = await client.send(new BatchGetProjectsCommand({ names: [physicalId] }), options);
      const projects = resp.projects ?? [];
      if (projects.length === 0) {
        return resp.projectsNotFound?.includes(physicalId) ? RESOURCE_NOT_FOUND : undefined;
      }
      return projects.length === 1 && projects[0]?.name === physicalId
        ? identityTimestamp(projects[0].created)
        : undefined;
    },
    () => false
  );
}
