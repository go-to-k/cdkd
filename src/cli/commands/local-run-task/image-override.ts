import {
  canonicalizeImageOverrideKeys,
  enforceImageOverrideOrphans,
  parseImageOverrideFlags,
  resolveImageOverrides,
  runImageOverrideBuilds,
} from 'cdk-local/internal';
import { CdkdError } from '../../../utils/error-handler.js';
import {
  assertEcsTaskImagesResolvable,
  type ResolvedEcsTask,
} from '../../../local/ecs-task-resolver.js';
import type { LocalRunTaskOptions } from './types.js';

export interface RunTaskImageOverrideResult {
  imageOverrideByContainer?: Map<string, string>;
  pinnedUncovered?: boolean;
}

/** Must match cdk-local's `runTaskOverrideKeyAliases`. */
function runTaskOverrideKeyAliases(task: ResolvedEcsTask): string[] {
  const id = task.taskDefinitionLogicalId;
  const out = new Set<string>([id, `${task.stack.stackName}:${id}`]);
  const metadata = task.resource.Metadata as Record<string, unknown> | undefined;
  const cdkPath = typeof metadata?.['aws:cdk:path'] === 'string' ? metadata['aws:cdk:path'] : '';
  if (cdkPath.length > 0) {
    const segments = cdkPath.split('/');
    while (
      segments.length > 1 &&
      ['Service', 'Resource', 'Default'].includes(segments[segments.length - 1]!)
    ) {
      segments.pop();
    }
    const tail = segments[segments.length - 1];
    if (tail) out.add(tail);
  }
  out.delete('');
  return [...out];
}

export interface RunTaskImageOverrideSelection {
  target: string;
  essential: ResolvedEcsTask['containers'][number] | undefined;
  pinned: boolean;
  overrides?: Awaited<ReturnType<typeof resolveImageOverrides>>;
  uncovered: string[];
}

/**
 * Run before the `--assume-task-role` STS call and the credentials file, so a run certain to be
 * refused is refused first.
 */
export async function selectRunTaskImageOverride(args: {
  task: ResolvedEcsTask;
  target: string;
  options: Pick<
    LocalRunTaskOptions,
    | 'imageOverride'
    | 'imageBuildArg'
    | 'imageBuildSecret'
    | 'imageTarget'
    | 'imageContext'
    | 'interactiveOverrides'
    | 'strictOverrides'
  >;
  cwd?: string;
}): Promise<RunTaskImageOverrideSelection> {
  const { task, target, options, cwd } = args;
  const essential = task.containers.find((c) => c.essential) ?? task.containers[0];
  const pinned = essential !== undefined && essential.image.kind !== 'cdk-asset';
  const pinnedTargets = pinned ? [target] : [];
  const pinnedLabels = new Map<string, string>();
  if (pinned) pinnedLabels.set(target, `${task.stack.stackName}/${task.taskDefinitionLogicalId}`);

  const pinnedAliases = new Map<string, string[]>();
  if (pinned) pinnedAliases.set(target, runTaskOverrideKeyAliases(task));
  const rawFlags = canonicalizeImageOverrideKeys(
    parseImageOverrideFlags({
      ...(options.imageOverride && { imageOverride: options.imageOverride }),
      ...(options.imageBuildArg && { imageBuildArg: options.imageBuildArg }),
      ...(options.imageBuildSecret && { imageBuildSecret: options.imageBuildSecret }),
      ...(options.imageTarget && { imageTarget: options.imageTarget }),
      ...(options.imageContext && { imageContext: options.imageContext }),
    }),
    pinnedAliases,
    [target]
  );

  if (
    pinnedTargets.length === 0 &&
    rawFlags.explicit.size === 0 &&
    rawFlags.pickerPaths.length === 0 &&
    rawFlags.perService.size === 0
  ) {
    assertEcsTaskImagesResolvable(task);
    return { target, essential, pinned, uncovered: [] };
  }

  assertEcsTaskImagesResolvable(task, new Set(essential !== undefined ? [essential.name] : []));

  const overrides = await resolveImageOverrides({
    rawFlags,
    pinnedTargets,
    pinnedLabels,
    interactiveBootPrompt: true,
    noInteractive: options.interactiveOverrides === false,
    ...(cwd !== undefined ? { cwd } : {}),
  });
  enforceImageOverrideOrphans(rawFlags, overrides);

  // Must precede `--strict-overrides`, so an unresolvable image refuses with its own message.
  assertEcsTaskImagesResolvable(
    task,
    new Set(overrides.has(target) && essential !== undefined ? [essential.name] : [])
  );

  const uncovered = pinnedTargets.filter((t) => !overrides.has(t));
  if (options.strictOverrides === true && uncovered.length > 0) {
    throw new CdkdError(
      '--strict-overrides set, but the task definition image is pinned to a deployed registry and ' +
        'no --image-override covered it. Pass --image-override <dockerfile> to rebuild it from local ' +
        'source, or drop --strict-overrides to run the pinned image as-is.',
      'LOCAL_RUN_TASK_STRICT_OVERRIDES'
    );
  }
  return { target, essential, pinned, overrides, uncovered };
}

export async function buildRunTaskImageOverride(
  selection: RunTaskImageOverrideSelection
): Promise<RunTaskImageOverrideResult> {
  const { target, essential, pinned, overrides, uncovered } = selection;
  if (!overrides) return {};
  if (overrides.size === 0) return { pinnedUncovered: pinned };

  const tags = await runImageOverrideBuilds(overrides);
  const tag = tags.get(target);
  if (tag !== undefined && essential !== undefined) {
    return { imageOverrideByContainer: new Map([[essential.name, tag]]) };
  }
  return { pinnedUncovered: pinned && uncovered.length > 0 };
}

export async function resolveRunTaskImageOverride(
  args: Parameters<typeof selectRunTaskImageOverride>[0]
): Promise<RunTaskImageOverrideResult> {
  return buildRunTaskImageOverride(await selectRunTaskImageOverride(args));
}
