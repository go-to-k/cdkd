import type { TaskRoleUnresolvedReason } from './role-arn.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../types/resource.js';
import type { ImageResolutionContext } from '../intrinsic-image.js';

export interface ResolvedEcsTask {
  stack: StackInfo;
  taskDefinitionLogicalId: string;
  resource: TemplateResource;
  family: string;
  networkMode: 'bridge' | 'awsvpc' | 'host' | 'none';
  taskRoleArn?: string;
  taskRoleUnresolved?: { logicalId: string; reason: TaskRoleUnresolvedReason };
  taskRoleUnproven?: boolean;
  executionRoleArn?: string;
  containers: ResolvedEcsContainer[];
  volumes: ResolvedEcsVolume[];
  runtimePlatform?: { cpuArchitecture: 'X86_64' | 'ARM64'; operatingSystemFamily: 'LINUX' };
  warnings: string[];
}

export interface UnresolvedCommandElement {
  field: 'Command' | 'EntryPoint' | 'HealthCheck.Command';
  index: number;
  reason: string;
}

export interface ResolvedEcsContainer {
  name: string;
  image: ResolvedEcsImage;
  command?: string[];
  entryPoint?: string[];
  workingDirectory?: string;
  environment: Record<string, string>;
  secrets: { name: string; valueFrom: string }[];
  resolvedDynamicReferenceKeys?: string[];
  droppedSecretNames?: string[];
  unresolvedCommandElements?: UnresolvedCommandElement[];
  portMappings: {
    name?: string;
    containerPort: number;
    hostPort?: number;
    protocol: 'tcp' | 'udp';
  }[];
  mountPoints: { sourceVolume: string; containerPath: string; readOnly: boolean }[];
  dependsOn: { containerName: string; condition: 'START' | 'COMPLETE' | 'SUCCESS' | 'HEALTHY' }[];
  links: string[];
  essential: boolean;
  healthCheck?: {
    command: string[];
    interval?: number;
    timeout?: number;
    retries?: number;
    startPeriod?: number;
  };
  user?: string;
  privileged?: boolean;
  readonlyRootFilesystem?: boolean;
  ulimits: { name: string; softLimit: number; hardLimit: number }[];
  warnings: string[];
}

export type ResolvedEcsImage =
  | { kind: 'cdk-asset'; assetHash?: string }
  | { kind: 'ecr'; uri: string; account: string; region: string }
  | { kind: 'public'; uri: string }
  | { kind: 'same-stack-ecr'; repoLogicalId: string; unresolvedReason: string }
  | { kind: 'unresolved'; unresolvedReason: string };

export interface ResolvedEcsVolume {
  name: string;
  kind: 'host' | 'docker';
  hostPath?: string;
  dockerVolumeConfig?: {
    scope: 'task' | 'shared';
    autoprovision?: boolean;
    driver?: string;
    driverOpts?: Record<string, string>;
    labels?: Record<string, string>;
  };
}

export type EcsImageResolutionContext = ImageResolutionContext & {
  cdkAssetContainerRepo?: string;
  ignoreStateForRoles?: boolean;
  stateRealSideLogicalIds?: readonly string[];
  imagePseudoParameters?: Record<string, NonNullable<ImageResolutionContext['pseudoParameters']>>;
};

export interface ParsedEcsTarget {
  stackPattern: string | null;
  pathOrId: string;
  isPath: boolean;
}

export interface EcsImageResolutionNeeds {
  needsPseudoParameters: boolean;
  needsAccountId: boolean;
  needsStateResources: boolean;
  needsEnvOrSecretSubstitution: boolean;
  needsCrossStackResolver: boolean;
  needsAssetRepoMarker: boolean;
  needsTaskRoleState: boolean;
}
