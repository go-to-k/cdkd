import { coerceCfnBoolean } from '../../config-shape.js';
import type { ECSProvider } from '../ecs-provider.js';
import type {
  LogConfiguration,
  Volume,
  ContainerDefinition,
  LinuxParameters,
  ProxyConfiguration,
} from '@aws-sdk/client-ecs';
import { camelToPascalCaseKeys } from '../agentcore-case-convert.js';

export function volumesToCfn(
  this: ECSProvider,
  volumes?: Volume[]
): Array<Record<string, unknown>> {
  if (!volumes) return [];
  return volumes.map((v) => {
    const out: Record<string, unknown> = {};
    if (v.name !== undefined) out['Name'] = v.name;
    if (v.host !== undefined) {
      const host: Record<string, unknown> = {};
      if (v.host.sourcePath !== undefined) host['SourcePath'] = v.host.sourcePath;
      out['Host'] = host;
    }
    if (v.dockerVolumeConfiguration !== undefined) {
      const d = v.dockerVolumeConfiguration;
      const docker: Record<string, unknown> = {};
      if (d.scope !== undefined) docker['Scope'] = d.scope;
      if (d.autoprovision !== undefined) docker['Autoprovision'] = d.autoprovision;
      if (d.driver !== undefined) docker['Driver'] = d.driver;
      if (d.driverOpts !== undefined) docker['DriverOpts'] = d.driverOpts;
      if (d.labels !== undefined) docker['Labels'] = d.labels;
      out['DockerVolumeConfiguration'] = docker;
    }
    if (v.efsVolumeConfiguration !== undefined) {
      const e = v.efsVolumeConfiguration;
      const efs: Record<string, unknown> = {};
      if (e.fileSystemId !== undefined) efs['FilesystemId'] = e.fileSystemId;
      if (e.rootDirectory !== undefined) efs['RootDirectory'] = e.rootDirectory;
      if (e.transitEncryption !== undefined) efs['TransitEncryption'] = e.transitEncryption;
      if (e.transitEncryptionPort !== undefined) {
        efs['TransitEncryptionPort'] = e.transitEncryptionPort;
      }
      if (e.authorizationConfig !== undefined) {
        const a = e.authorizationConfig;
        const auth: Record<string, unknown> = {};
        if (a.accessPointId !== undefined) auth['AccessPointId'] = a.accessPointId;
        if (a.iam !== undefined) auth['IAM'] = a.iam;
        efs['AuthorizationConfig'] = auth;
      }
      out['EFSVolumeConfiguration'] = efs;
    }
    if (v.s3filesVolumeConfiguration !== undefined) {
      const s = v.s3filesVolumeConfiguration;
      const s3f: Record<string, unknown> = {};
      if (s.fileSystemArn !== undefined) s3f['FileSystemArn'] = s.fileSystemArn;
      if (s.accessPointArn !== undefined) s3f['AccessPointArn'] = s.accessPointArn;
      if (s.rootDirectory !== undefined) s3f['RootDirectory'] = s.rootDirectory;
      if (s.transitEncryptionPort !== undefined) {
        s3f['TransitEncryptionPort'] = s.transitEncryptionPort;
      }
      out['S3FilesVolumeConfiguration'] = s3f;
    }
    if (v.fsxWindowsFileServerVolumeConfiguration !== undefined) {
      const f = v.fsxWindowsFileServerVolumeConfiguration;
      const fsx: Record<string, unknown> = {};
      if (f.fileSystemId !== undefined) fsx['FileSystemId'] = f.fileSystemId;
      if (f.rootDirectory !== undefined) fsx['RootDirectory'] = f.rootDirectory;
      if (f.authorizationConfig !== undefined) {
        const a = f.authorizationConfig;
        const auth: Record<string, unknown> = {};
        if (a.credentialsParameter !== undefined) {
          auth['CredentialsParameter'] = a.credentialsParameter;
        }
        if (a.domain !== undefined) auth['Domain'] = a.domain;
        fsx['AuthorizationConfig'] = auth;
      }
      out['FSxWindowsFileServerVolumeConfiguration'] = fsx;
    }
    if (v.configuredAtLaunch !== undefined) out['ConfiguredAtLaunch'] = v.configuredAtLaunch;
    return out;
  });
}

export function proxyConfigurationToCfn(
  this: ECSProvider,
  config: ProxyConfiguration
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (config.type !== undefined) out['Type'] = config.type;
  if (config.containerName !== undefined) out['ContainerName'] = config.containerName;
  if (config.properties !== undefined) {
    out['ProxyConfigurationProperties'] = config.properties.map((p) => ({
      Name: p.name,
      Value: p.value,
    }));
  }
  return out;
}

/**
 * Emit only fields convertContainerDefinitions can set and drop AWS's empty/zero defaults, or
 * drift is phantom. Free-form maps are copied verbatim.
 */
export function containerDefinitionsToCfn(
  this: ECSProvider,
  defs?: ContainerDefinition[]
): Array<Record<string, unknown>> {
  if (!defs) return [];
  return defs.map((c) => {
    const out: Record<string, unknown> = {};
    if (c.name !== undefined) out['Name'] = c.name;
    if (c.image !== undefined) out['Image'] = c.image;
    if (c.cpu !== undefined && c.cpu !== 0) out['Cpu'] = c.cpu;
    if (c.memory !== undefined) out['Memory'] = c.memory;
    if (c.memoryReservation !== undefined) out['MemoryReservation'] = c.memoryReservation;
    if (c.essential !== undefined) out['Essential'] = c.essential;
    if (c.command && c.command.length > 0) out['Command'] = [...c.command];
    if (c.entryPoint && c.entryPoint.length > 0) out['EntryPoint'] = [...c.entryPoint];
    if (c.environment && c.environment.length > 0) {
      out['Environment'] = c.environment.map((e) => ({ Name: e.name, Value: e.value }));
    }
    if (c.environmentFiles && c.environmentFiles.length > 0) {
      out['EnvironmentFiles'] = c.environmentFiles.map((e) => ({ Type: e.type, Value: e.value }));
    }
    if (c.secrets && c.secrets.length > 0) {
      out['Secrets'] = c.secrets.map((s) => ({ Name: s.name, ValueFrom: s.valueFrom }));
    }
    if (c.portMappings && c.portMappings.length > 0) {
      out['PortMappings'] = camelToPascalCaseKeys(c.portMappings);
    }
    if (c.mountPoints && c.mountPoints.length > 0) {
      out['MountPoints'] = camelToPascalCaseKeys(c.mountPoints);
    }
    if (c.volumesFrom && c.volumesFrom.length > 0) {
      out['VolumesFrom'] = camelToPascalCaseKeys(c.volumesFrom);
    }
    if (c.dependsOn && c.dependsOn.length > 0) {
      out['DependsOn'] = camelToPascalCaseKeys(c.dependsOn);
    }
    if (c.links && c.links.length > 0) out['Links'] = [...c.links];
    if (c.workingDirectory !== undefined) out['WorkingDirectory'] = c.workingDirectory;
    if (c.disableNetworking !== undefined) out['DisableNetworking'] = c.disableNetworking;
    if (c.privileged !== undefined) out['Privileged'] = c.privileged;
    if (c.readonlyRootFilesystem !== undefined) {
      out['ReadonlyRootFilesystem'] = c.readonlyRootFilesystem;
    }
    if (c.user !== undefined) out['User'] = c.user;
    if (c.ulimits && c.ulimits.length > 0) out['Ulimits'] = camelToPascalCaseKeys(c.ulimits);
    if (c.logConfiguration) {
      out['LogConfiguration'] = this.logConfigurationToCfn(c.logConfiguration);
    }
    if (c.healthCheck) out['HealthCheck'] = camelToPascalCaseKeys(c.healthCheck);
    if (c.linuxParameters) {
      const lp = this.linuxParametersToCfn(c.linuxParameters);
      if (Object.keys(lp).length > 0) out['LinuxParameters'] = lp;
    }
    if (c.dockerLabels && Object.keys(c.dockerLabels).length > 0) {
      out['DockerLabels'] = { ...c.dockerLabels };
    }
    if (c.startTimeout !== undefined) out['StartTimeout'] = c.startTimeout;
    if (c.stopTimeout !== undefined) out['StopTimeout'] = c.stopTimeout;
    if (c.interactive !== undefined) out['Interactive'] = c.interactive;
    if (c.pseudoTerminal !== undefined) out['PseudoTerminal'] = c.pseudoTerminal;
    if (c.repositoryCredentials) {
      out['RepositoryCredentials'] = camelToPascalCaseKeys(c.repositoryCredentials);
    }
    if (c.firelensConfiguration) {
      const fc: Record<string, unknown> = {};
      if (c.firelensConfiguration.type !== undefined) fc['Type'] = c.firelensConfiguration.type;
      if (
        c.firelensConfiguration.options &&
        Object.keys(c.firelensConfiguration.options).length > 0
      ) {
        fc['Options'] = { ...c.firelensConfiguration.options };
      }
      if (Object.keys(fc).length > 0) out['FirelensConfiguration'] = fc;
    }
    if (c.resourceRequirements && c.resourceRequirements.length > 0) {
      out['ResourceRequirements'] = camelToPascalCaseKeys(c.resourceRequirements);
    }
    if (c.systemControls && c.systemControls.length > 0) {
      out['SystemControls'] = camelToPascalCaseKeys(c.systemControls);
    }
    if (c.extraHosts && c.extraHosts.length > 0) {
      out['ExtraHosts'] = camelToPascalCaseKeys(c.extraHosts);
    }
    if (c.restartPolicy) out['RestartPolicy'] = camelToPascalCaseKeys(c.restartPolicy);
    if (c.dnsServers && c.dnsServers.length > 0) out['DnsServers'] = [...c.dnsServers];
    if (c.dnsSearchDomains && c.dnsSearchDomains.length > 0) {
      out['DnsSearchDomains'] = [...c.dnsSearchDomains];
    }
    if (c.dockerSecurityOptions && c.dockerSecurityOptions.length > 0) {
      out['DockerSecurityOptions'] = [...c.dockerSecurityOptions];
    }
    if (c.credentialSpecs && c.credentialSpecs.length > 0) {
      out['CredentialSpecs'] = [...c.credentialSpecs];
    }
    if (c.hostname !== undefined) out['Hostname'] = c.hostname;
    // AWS returns versionConsistency 'enabled' when the template omits it.
    if (c.versionConsistency !== undefined && c.versionConsistency !== 'enabled') {
      out['VersionConsistency'] = c.versionConsistency;
    }
    return out;
  });
}

export function logConfigurationToCfn(
  this: ECSProvider,
  lc: LogConfiguration
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (lc.logDriver !== undefined) out['LogDriver'] = lc.logDriver;
  if (lc.options && Object.keys(lc.options).length > 0) out['Options'] = { ...lc.options };
  if (lc.secretOptions && lc.secretOptions.length > 0) {
    out['SecretOptions'] = lc.secretOptions.map((s) => ({
      Name: s.name,
      ValueFrom: s.valueFrom,
    }));
  }
  return out;
}

export function linuxParametersToCfn(
  this: ECSProvider,
  lp: LinuxParameters
): Record<string, unknown> {
  const out = camelToPascalCaseKeys(lp) as Record<string, unknown>;
  const caps = out['Capabilities'] as Record<string, unknown> | undefined;
  if (caps) {
    const normalized: Record<string, unknown> = {};
    if (Array.isArray(caps['Add']) && caps['Add'].length > 0) normalized['Add'] = caps['Add'];
    if (Array.isArray(caps['Drop']) && caps['Drop'].length > 0) normalized['Drop'] = caps['Drop'];
    if (Object.keys(normalized).length > 0) out['Capabilities'] = normalized;
    else delete out['Capabilities'];
  }
  for (const key of ['Devices', 'Tmpfs']) {
    if (Array.isArray(out[key]) && (out[key] as unknown[]).length === 0) delete out[key];
  }
  return out;
}

export function coerceBool(this: ECSProvider, value: unknown): boolean | undefined {
  return coerceCfnBoolean(value);
}
