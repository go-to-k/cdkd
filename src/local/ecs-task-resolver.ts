import { EcsTaskResolutionError } from 'cdk-local/internal';

export type {
  ResolvedEcsTask,
  ResolvedEcsContainer,
  ResolvedEcsImage,
  ResolvedEcsVolume,
  EcsImageResolutionContext,
  ParsedEcsTarget,
  EcsImageResolutionNeeds,
} from './ecs-task-resolver/types.js';
export { detectEcsImageResolutionNeeds } from './ecs-task-resolver/needs.js';
export {
  ecsTaskLogicalIdInStack,
  parseEcsTarget,
  resolveEcsTaskTarget,
} from './ecs-task-resolver/target.js';
export { assertEcsTaskImagesResolvable } from './ecs-task-resolver/image.js';
export {
  TASK_ROLE_ACCOUNT_PLACEHOLDER,
  TASK_ROLE_PARTITION_PLACEHOLDER,
  type TaskRoleUnresolvedReason,
} from './ecs-task-resolver/role-arn.js';
export { checkVolumeHostPath } from './ecs-task-resolver/volume.js';
export { applyCrossStackResolverToTask } from './ecs-task-resolver/cross-stack.js';
export { assertEcsTaskCommandsResolved } from './ecs-task-resolver/container.js';

export { EcsTaskResolutionError };

export { derivePartitionAndUrlSuffix } from '../utils/aws-partition.js';
