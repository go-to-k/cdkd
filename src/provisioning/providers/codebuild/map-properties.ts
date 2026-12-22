import {
  type SourceType,
  type EnvironmentType,
  type ComputeType,
  type ArtifactsType,
  type ArtifactNamespace,
  type ArtifactPackaging,
  type EnvironmentVariableType,
  type CacheType,
  type CacheMode,
  type HostKernel,
  type ImagePullCredentialsType,
  type SourceAuthType,
  type ProjectSource,
  type CreateProjectCommandInput,
  type BatchReportModeType,
} from '@aws-sdk/client-codebuild';
import { coerceCfnBoolean, readConfigString, requireConfigArray } from '../../config-shape.js';
import type { CodeBuildProvider } from '../codebuild-provider.js';
import { sourceReportsBuildStatus } from './drift.js';

/**
 * Keep the declared return type: its excess-property check catches misspelled SDK members that
 * would be silently dropped.
 */
export function mapSource(
  this: CodeBuildProvider,
  source: Record<string, unknown> | undefined,
  containerPath: string
): ProjectSource {
  // Test `== null`, not falsiness: `Source: ''` must be refused, not silently built as NO_SOURCE.
  if (source == null) {
    return { type: 'NO_SOURCE' as SourceType };
  }

  let buildspec: string | undefined;
  if (source['BuildSpec'] !== undefined) {
    const bs = source['BuildSpec'];
    buildspec = typeof bs === 'object' ? JSON.stringify(bs) : (bs as string);
  }

  const cfnAuth = source['Auth'] as Record<string, unknown> | undefined;
  const cfnGitSubmodules = source['GitSubmodulesConfig'] as Record<string, unknown> | undefined;
  const cfnBuildStatus = source['BuildStatusConfig'] as Record<string, unknown> | undefined;

  return {
    type: readConfigString(source, 'Type', 'NO_SOURCE', containerPath) as SourceType,
    buildspec,
    location: source['Location'] as string | undefined,
    gitCloneDepth: source['GitCloneDepth'] as number | undefined,
    insecureSsl: source['InsecureSsl'] as boolean | undefined,
    reportBuildStatus:
      coerceCfnBoolean(source['ReportBuildStatus']) ??
      (source['ReportBuildStatus'] as boolean | undefined),
    sourceIdentifier: source['SourceIdentifier'] as string | undefined,
    auth: cfnAuth
      ? {
          type: cfnAuth['Type'] as SourceAuthType,
          resource: cfnAuth['Resource'] as string | undefined,
        }
      : undefined,
    gitSubmodulesConfig: cfnGitSubmodules
      ? { fetchSubmodules: cfnGitSubmodules['FetchSubmodules'] as boolean }
      : undefined,
    buildStatusConfig: cfnBuildStatus
      ? {
          context: cfnBuildStatus['Context'] as string | undefined,
          targetUrl: cfnBuildStatus['TargetUrl'] as string | undefined,
        }
      : undefined,
  };
}

export function mapArtifacts(
  this: CodeBuildProvider,
  artifacts: Record<string, unknown> | undefined,
  containerPath: string
) {
  if (artifacts == null) {
    return { type: 'NO_ARTIFACTS' as ArtifactsType };
  }

  return {
    type: readConfigString(artifacts, 'Type', 'NO_ARTIFACTS', containerPath) as ArtifactsType,
    location: artifacts['Location'] as string | undefined,
    path: artifacts['Path'] as string | undefined,
    name: artifacts['Name'] as string | undefined,
    namespaceType: artifacts['NamespaceType'] as ArtifactNamespace | undefined,
    packaging: artifacts['Packaging'] as ArtifactPackaging | undefined,
    overrideArtifactName: artifacts['OverrideArtifactName'] as boolean | undefined,
    encryptionDisabled: artifacts['EncryptionDisabled'] as boolean | undefined,
    artifactIdentifier: artifacts['ArtifactIdentifier'] as string | undefined,
  };
}

export function mapProperties(
  this: CodeBuildProvider,
  undeclaredName: () => string,
  properties: Record<string, unknown>
): CreateProjectCommandInput {
  const name = (properties['Name'] as string | undefined) ?? undeclaredName();
  const source = properties['Source'] as Record<string, unknown> | undefined;
  const environment = properties['Environment'] as Record<string, unknown> | undefined;
  // `readCurrentState` emits `''` placeholders that the AWS API rejects; drop them before sending.
  const sanitizeOptionalString = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return value as string | undefined;
    return value === '' ? undefined : value;
  };
  const serviceRole = sanitizeOptionalString(properties['ServiceRole']);
  const artifacts = properties['Artifacts'] as Record<string, unknown> | undefined;
  const tags = properties['Tags'] as Array<{ Key: string; Value: string }> | undefined;

  const envVars = environment?.['EnvironmentVariables'] as
    | Array<{ Name: string; Value: string; Type?: string }>
    | undefined;

  const cfnFleet = environment?.['Fleet'] as Record<string, unknown> | undefined;
  const cfnDockerServer = environment?.['DockerServer'] as Record<string, unknown> | undefined;

  const cfnCache = properties['Cache'] as Record<string, unknown> | undefined;
  const cache = cfnCache
    ? {
        type: cfnCache['Type'] as string as CacheType,
        location: cfnCache['Location'] as string | undefined,
        modes: cfnCache['Modes'] as CacheMode[] | undefined,
        cacheNamespace: cfnCache['CacheNamespace'] as string | undefined,
      }
    : undefined;

  const cfnVpcConfig = properties['VpcConfig'] as Record<string, unknown> | undefined;
  const vpcConfig = cfnVpcConfig
    ? {
        vpcId: cfnVpcConfig['VpcId'] as string | undefined,
        subnets: cfnVpcConfig['Subnets'] as string[] | undefined,
        securityGroupIds: cfnVpcConfig['SecurityGroupIds'] as string[] | undefined,
      }
    : undefined;

  const cfnLogsConfig = properties['LogsConfig'] as Record<string, unknown> | undefined;
  let logsConfig: Record<string, unknown> | undefined;
  if (cfnLogsConfig) {
    const cwLogs = cfnLogsConfig['CloudWatchLogs'] as Record<string, unknown> | undefined;
    const s3Logs = cfnLogsConfig['S3Logs'] as Record<string, unknown> | undefined;
    logsConfig = {
      cloudWatchLogs: cwLogs
        ? {
            status: cwLogs['Status'] as string | undefined,
            groupName: cwLogs['GroupName'] as string | undefined,
            streamName: cwLogs['StreamName'] as string | undefined,
          }
        : undefined,
      s3Logs: s3Logs
        ? {
            status: s3Logs['Status'] as string | undefined,
            location: s3Logs['Location'] as string | undefined,
            encryptionDisabled: s3Logs['EncryptionDisabled'] as boolean | undefined,
          }
        : undefined,
    };
  }

  const cfnSecondarySources = properties['SecondarySources'] as
    | Array<Record<string, unknown>>
    | undefined;
  const secondarySources =
    cfnSecondarySources == null
      ? undefined
      : requireConfigArray(cfnSecondarySources, 'AWS::CodeBuild::Project SecondarySources').map(
          (s) => this.mapSource(s, 'AWS::CodeBuild::Project SecondarySources[]')
        );

  const cfnSecondaryArtifacts = properties['SecondaryArtifacts'] as
    | Array<Record<string, unknown>>
    | undefined;
  const secondaryArtifacts =
    cfnSecondaryArtifacts == null
      ? undefined
      : requireConfigArray(cfnSecondaryArtifacts, 'AWS::CodeBuild::Project SecondaryArtifacts').map(
          (a) => this.mapArtifacts(a, 'AWS::CodeBuild::Project SecondaryArtifacts[]')
        );

  const cfnSecondarySourceVersions = properties['SecondarySourceVersions'] as
    | Array<Record<string, unknown>>
    | undefined;
  const secondarySourceVersions = cfnSecondarySourceVersions
    ? cfnSecondarySourceVersions.map((sv) => ({
        sourceIdentifier: sv['SourceIdentifier'] as string,
        sourceVersion: sv['SourceVersion'] as string,
      }))
    : undefined;

  const cfnFileSystemLocations = properties['FileSystemLocations'] as
    | Array<Record<string, unknown>>
    | undefined;
  const fileSystemLocations = cfnFileSystemLocations
    ? cfnFileSystemLocations.map((fsl) => ({
        type: fsl['Type'] as 'EFS' | undefined,
        location: fsl['Location'] as string | undefined,
        mountPoint: fsl['MountPoint'] as string | undefined,
        identifier: fsl['Identifier'] as string | undefined,
        mountOptions: fsl['MountOptions'] as string | undefined,
      }))
    : undefined;

  const cfnBuildBatchConfig = properties['BuildBatchConfig'] as Record<string, unknown> | undefined;
  let buildBatchConfig: Record<string, unknown> | undefined;
  if (cfnBuildBatchConfig) {
    const restrictions = cfnBuildBatchConfig['Restrictions'] as Record<string, unknown> | undefined;
    buildBatchConfig = {
      serviceRole: cfnBuildBatchConfig['ServiceRole'] as string | undefined,
      combineArtifacts: cfnBuildBatchConfig['CombineArtifacts'] as boolean | undefined,
      timeoutInMins: cfnBuildBatchConfig['TimeoutInMins'] as number | undefined,
      batchReportMode: sourceReportsBuildStatus(source)
        ? (cfnBuildBatchConfig['BatchReportMode'] as BatchReportModeType | undefined)
        : undefined,
      restrictions: restrictions
        ? {
            maximumBuildsAllowed: restrictions['MaximumBuildsAllowed'] as number | undefined,
            computeTypesAllowed: restrictions['ComputeTypesAllowed'] as string[] | undefined,
            fleetsAllowed: restrictions['FleetsAllowed'] as string[] | undefined,
          }
        : undefined,
    };
  }

  return {
    name,
    source: this.mapSource(source, 'AWS::CodeBuild::Project Source'),
    environment: {
      type: readConfigString(
        environment,
        'Type',
        'LINUX_CONTAINER',
        'AWS::CodeBuild::Project Environment'
      ) as EnvironmentType,
      computeType: readConfigString(
        environment,
        'ComputeType',
        'BUILD_GENERAL1_SMALL',
        'AWS::CodeBuild::Project Environment'
      ) as ComputeType,
      image: environment?.['Image'] as string | undefined,
      environmentVariables: envVars
        ? envVars.map((v) => ({
            name: v.Name,
            value: v.Value,
            type: (v.Type ?? 'PLAINTEXT') as EnvironmentVariableType,
          }))
        : undefined,
      privilegedMode: environment?.['PrivilegedMode'] as boolean | undefined,
      certificate: environment?.['Certificate'] as string | undefined,
      imagePullCredentialsType: environment?.['ImagePullCredentialsType'] as
        | ImagePullCredentialsType
        | undefined,
      hostKernel: environment?.['HostKernel'] as HostKernel | undefined,
      fleet: cfnFleet ? { fleetArn: cfnFleet['FleetArn'] as string | undefined } : undefined,
      dockerServer: cfnDockerServer
        ? {
            computeType: cfnDockerServer['ComputeType'] as ComputeType,
            securityGroupIds: cfnDockerServer['SecurityGroupIds'] as string[] | undefined,
          }
        : undefined,
      registryCredential: environment?.['RegistryCredential']
        ? {
            credential: (environment['RegistryCredential'] as Record<string, unknown>)[
              'Credential'
            ] as string,
            credentialProvider: (environment['RegistryCredential'] as Record<string, unknown>)[
              'CredentialProvider'
            ] as 'SECRETS_MANAGER',
          }
        : undefined,
    },
    serviceRole,
    artifacts: this.mapArtifacts(artifacts, 'AWS::CodeBuild::Project Artifacts'),
    tags: tags ? tags.map((t) => ({ key: t.Key, value: t.Value })) : undefined,
    description: properties['Description'] as string | undefined,
    timeoutInMinutes: properties['TimeoutInMinutes'] as number | undefined,
    queuedTimeoutInMinutes: properties['QueuedTimeoutInMinutes'] as number | undefined,
    encryptionKey: sanitizeOptionalString(properties['EncryptionKey']),
    cache,
    vpcConfig,
    logsConfig,
    concurrentBuildLimit: properties['ConcurrentBuildLimit'] as number | undefined,
    autoRetryLimit: properties['AutoRetryLimit'] as number | undefined,
    secondarySources,
    secondaryArtifacts,
    secondarySourceVersions,
    fileSystemLocations,
    buildBatchConfig,
    badgeEnabled: properties['BadgeEnabled'] as boolean | undefined,
    sourceVersion: sanitizeOptionalString(properties['SourceVersion']),
  };
}
