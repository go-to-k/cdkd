import { Synthesizer } from '../../../synthesis/synthesizer.js';
import { StageLoadError } from '../../../synthesis/failed-stages.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { safeStringify } from '../../../utils/aws-failure-text.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import {
  inferCrossStackStackDeps,
  type CrossStackNameScope,
} from '../../../analyzer/cross-stack-deps.js';
import { parseContextOptions } from '../../options.js';
import { resolveApp } from '../../config-loader.js';
import {
  matchStacks,
  refuseStackNameRegionCollisions,
  stackMatchesPattern,
  stacksForDependency,
  describeStack,
  partitionTopLevel,
  renderAllLeftOutStageStacks,
  renderStacksNoLongerSelected,
  stacksNoLongerSelected,
  renderAllNoTopLevelStacks,
  renderNotInAppWarning,
  renderUnmatchedPatternsWarning,
  unmatchedPatterns,
  type StackLike,
} from '../../stack-matcher.js';
import { orderConsumersBeforeProducers } from './helpers.js';

export type AppStack = StackLike & {
  region?: string;
  account?: string;
  terminationProtection?: boolean;
  template?: CloudFormationTemplate;
  nestedTemplates?: Record<string, string>;
  dependencyNames?: string[];
};

export type DestroyTarget = {
  stackName: string;
  synth: AppStack | undefined;
  dependsOnSelected?: AppStack;
};

export interface DestroySelection {
  appStacks: AppStack[];
  synthScanStacks: CrossStackNameScope[];
  stackPatterns: string[];
  allStateRefs: Awaited<ReturnType<S3StateBackend['listStacks']>>;
  targets: DestroyTarget[];
  namesAppStack: Set<string>;
}

export async function selectDestroyTargets(
  stackArgs: string[],
  options: {
    app?: string;
    output?: string;
    context?: string[];
    lookups?: boolean;
    all?: boolean;
    stack?: string;
    exclusively?: boolean;
  },
  stateBackend: S3StateBackend,
  logger: ConsoleLogger
): Promise<DestroySelection | undefined> {
  const appCmd = options.app || resolveApp();
  let appStacks: AppStack[] = [];
  let synthScanStacks: CrossStackNameScope[] = [];
  let synthesized = false;
  let synthError: Error | undefined;

  if (appCmd) {
    try {
      const synthesizer = new Synthesizer();
      const context = parseContextOptions(options.context);
      const result = await synthesizer.synthesize({
        app: appCmd,
        output: options.output || 'cdk.out',
        ...(Object.keys(context).length > 0 && { context }),
        ...(options.lookups !== undefined && { lookups: options.lookups }),
        // deferMacroExpansion: destroy works off state, and a failing macro expansion must not
        // make a stack undestroyable.
        deferMacroExpansion: true,
        failedLookupsCheckedByCaller: true,
      });
      appStacks = result.stacks.map((s) => ({
        stackName: s.stackName,
        displayName: s.displayName,
        ...(s.stagePath !== undefined && { stagePath: s.stagePath }),
        ...(s.region && { region: s.region }),
        ...(s.account && { account: s.account }),
        ...(s.terminationProtection !== undefined && {
          terminationProtection: s.terminationProtection,
        }),
        template: s.template,
        ...(s.nestedTemplates !== undefined && { nestedTemplates: s.nestedTemplates }),
        dependencyNames: s.dependencyNames,
      }));
      synthScanStacks = result.stacks.map((s) => ({
        stackName: s.stackName,
        template: s.template,
        ...(s.region && { region: s.region }),
      }));
      synthesized = true;
    } catch (error) {
      // A Stage load failure is fatal: no state fallback, even for an exact name.
      if (error instanceof StageLoadError) {
        const named = new StageLoadError(
          `${error.message} To destroy a deployed stack without the app: ` +
            `${pasteableCommand('cdkd state destroy', [{ hole: 'stack' }]).command}.`
        );
        if (typeof error.stack === 'string') {
          const headerLines = `${error.name}: ${error.message}`.split('\n').length;
          const frames = error.stack.split('\n').slice(headerLines).join('\n');
          if (frames.length > 0) named.stack = `${named.name}: ${named.message}\n${frames}`;
        }
        throw named;
      }
      synthError = error instanceof Error ? error : new Error(safeStringify(error));
      logger.debug('Could not synthesize app, falling back to state-based stack list');
    }
  }

  const stackPatterns = stackArgs.length > 0 ? stackArgs : options.stack ? [options.stack] : [];
  const wildcardPatterns = stackPatterns.filter((p) => p.includes('*') || p.includes('?'));
  if (appStacks.length === 0 && (options.all || wildcardPatterns.length > 0)) {
    // Without app stacks, --all/wildcards over state would reach other apps' stacks in the bucket.
    const selector = options.all ? '--all' : wildcardPatterns.map((p) => displaySafe(p)).join(', ');
    if (synthesized) {
      throw new Error(
        `${selector} selects among the stacks this app synthesizes, and it synthesized none; ` +
          'refusing to fall back to every stack in state.'
      );
    }
    throw new CdkdError(
      `${selector} selects among the stacks this app synthesizes, and ` +
        (synthError ? 'the app could not be synthesized' : 'no app is configured') +
        '; refusing to fall back to every stack in state, which spans every app ' +
        'sharing this state bucket. ' +
        (synthError
          ? 'Fix the app so it synthesizes'
          : 'Configure the app with --app or cdk.json') +
        `, or name each stack exactly: ${pasteableCommand('cdkd destroy', [{ hole: 'stack' }]).command}, or ${pasteableCommand('cdkd state destroy', [{ hole: 'stack' }]).command}, ` +
        'which needs no app.',
      'DESTROY_NO_APP_SCOPE',
      synthError
    );
  }

  if (options.all && appStacks.length > 0) {
    const app = partitionTopLevel(appStacks);
    if (app.topLevel.length === 0) throw new Error(renderAllNoTopLevelStacks(app.inStages));
  }

  const allStateRefs = await stateBackend.listStacks();
  let candidateStacks: StackLike[];
  if (appStacks.length > 0) {
    const stateNames = new Set(allStateRefs.map((r) => r.stackName));
    candidateStacks = appStacks.filter((s) => stateNames.has(s.stackName));
  } else if (stackArgs.length > 0 || options.stack) {
    const seen = new Set<string>();
    candidateStacks = [];
    for (const ref of allStateRefs) {
      if (seen.has(ref.stackName)) continue;
      seen.add(ref.stackName);
      candidateStacks.push({ stackName: ref.stackName });
    }
  } else {
    throw new CdkdError(
      'Could not determine which stacks belong to this app. ' +
        'Specify stack names explicitly, or ensure --app / cdk.json is configured.',
      'DESTROY_NO_STACK_SELECTED',
      synthError
    );
  }

  const appStackSet = new Set<StackLike>(appStacks);
  const toTarget = (s: StackLike): DestroyTarget => ({
    stackName: s.stackName,
    synth: appStackSet.has(s) ? (s as AppStack) : undefined,
  });
  const expandSelection = (
    selected: DestroyTarget[],
    seeds: readonly AppStack[]
  ): DestroyTarget[] => {
    if (options.exclusively === true) return selected;
    if (appStacks.length === 0) {
      if (selected.length > 0) {
        logger.warn(
          'No synthesized app stack to read stack dependencies from, so only the named ' +
            'stack(s) are destroyed: a deployed stack that depends on one, if any, stays ' +
            'deployed. Run destroy from the CDK app to destroy its dependents too.'
        );
      }
      return selected;
    }
    const added = expandDestroyTargetsDownstream(seeds, appStacks, deployedIn(allStateRefs));
    for (const t of added.notDeployed) {
      logger.debug(
        safeMsg`Not destroying ${describeStack(t)}, which depends on a selected stack: it is not deployed`
      );
    }
    if (added.targets.length > 0) {
      logger.info(
        safeMsg`Also destroying ${added.targets.length} stack(s) that depend on the selected stack(s) (pass -e / --exclusively to destroy only the named stacks): ${added.targets.map((t) => describeWithDependency(t)).join(', ')}`
      );
    }
    return [...selected, ...added.targets];
  };
  let targets: DestroyTarget[];
  const namesAppStack = new Set<string>();
  if (options.all) {
    const { topLevel, inStages } = partitionTopLevel(candidateStacks);
    targets = expandSelection(
      topLevel.map(toTarget),
      partitionTopLevel(appStacks).topLevel as AppStack[]
    );
    const expanded = new Set<StackLike>(targets.flatMap((t) => (t.synth ? [t.synth] : [])));
    const leftOut = inStages.filter((s) => !expanded.has(s));
    if (leftOut.length > 0) logger.warn(renderAllLeftOutStageStacks(leftOut));
  } else if (stackPatterns.length > 0) {
    const selectFrom = appStacks.length > 0 ? appStacks : candidateStacks;
    const inState = new Set(candidateStacks.map((s) => s.stackName));
    // Match against the whole app, then filter to state: an exact CDK id must not fall through to
    // another stack's physical name.
    const matched = matchStacks(selectFrom, stackPatterns, { dedupe: 'identity' });
    targets = expandSelection(
      matched.filter((s) => inState.has(s.stackName)).map(toTarget),
      matched.filter((s) => appStackSet.has(s)) as AppStack[]
    );
    if (appStacks.length > 0) {
      const gone = stacksNoLongerSelected(
        candidateStacks,
        stackPatterns,
        new Set(targets.map((t) => t.stackName))
      );
      if (gone.stacks.length > 0) {
        logger.warn(renderStacksNoLongerSelected(gone.patterns, gone.stacks));
      }
    }
    const stateNames = new Set(allStateRefs.map((r) => r.stackName));
    const unmatched = unmatchedPatterns(selectFrom, stackPatterns, (s) => inState.has(s.stackName));
    if (appStacks.length > 0) {
      for (const p of stackPatterns) {
        if (appStacks.some((s) => stackMatchesPattern(s, p))) namesAppStack.add(p);
      }
    }
    const inStateOnly = unmatched.filter((p) => stateNames.has(p) && !namesAppStack.has(p));
    const absent = unmatched.filter((p) => !inStateOnly.includes(p));
    if (absent.length > 0) {
      logger.warn(renderUnmatchedPatternsWarning(absent, 'in state'));
    }
    if (targets.length > 0 && inStateOnly.length > 0) {
      logger.warn(renderNotInAppWarning(inStateOnly));
    }
  } else if (candidateStacks.length === 1) {
    targets = candidateStacks.map(toTarget);
  } else if (candidateStacks.length === 0) {
    logger.info('No stacks found in state');
    return;
  } else {
    throw new Error(
      `Multiple stacks found: ${candidateStacks.map(describeStack).join(', ')}. ` +
        `Specify stack name(s) or use --all (top-level stacks; '**' for every stack)`
    );
  }

  return { appStacks, synthScanStacks, stackPatterns, allStateRefs, targets, namesAppStack };
}

export function expandDestroyTargetsDownstream(
  seeds: readonly AppStack[],
  appStacks: readonly AppStack[],
  isDeployed: (stack: AppStack) => boolean
): { targets: DestroyTarget[]; notDeployed: AppStack[] } {
  const dependentsOf = new Map<AppStack, AppStack[]>();
  for (const stack of appStacks) {
    for (const depName of stack.dependencyNames ?? []) {
      for (const producer of stacksForDependency(depName, stack, appStacks)) {
        const list = dependentsOf.get(producer) ?? [];
        list.push(stack);
        dependentsOf.set(producer, list);
      }
    }
  }
  const seen = new Set<AppStack>(seeds);
  const queue: Array<[AppStack, AppStack]> = seeds.map((s) => [s, s]);
  const targets: DestroyTarget[] = [];
  const notDeployed: AppStack[] = [];
  while (queue.length > 0) {
    const [producer, seed] = queue.shift()!;
    for (const dependent of dependentsOf.get(producer) ?? []) {
      if (seen.has(dependent)) continue;
      seen.add(dependent);
      queue.push([dependent, seed]);
      if (isDeployed(dependent)) {
        targets.push({ stackName: dependent.stackName, synth: dependent, dependsOnSelected: seed });
      } else {
        notDeployed.push(dependent);
      }
    }
  }
  return { targets, notDeployed };
}

export function deployedIn(
  stateRefs: ReadonlyArray<{ stackName: string; region?: string | undefined }>
): (stack: AppStack) => boolean {
  return (stack) =>
    stateRefs.some(
      (r) =>
        r.stackName === stack.stackName &&
        (stack.region === undefined || r.region === undefined || r.region === stack.region)
    );
}

function manifestAncestors(stack: AppStack, appStacks: readonly AppStack[]): Set<AppStack> {
  const found = new Set<AppStack>();
  const queue = [stack];
  while (queue.length > 0) {
    const s = queue.shift()!;
    for (const depName of s.dependencyNames ?? []) {
      for (const producer of stacksForDependency(depName, s, appStacks)) {
        if (producer === stack || found.has(producer)) continue;
        found.add(producer);
        queue.push(producer);
      }
    }
  }
  return found;
}

export function describeWithDependency(
  t: DestroyTarget,
  describe: (t: DestroyTarget) => string = (x) =>
    x.synth !== undefined ? describeStack(x.synth) : displaySafe(x.stackName)
): string {
  const name = describe(t);
  return t.dependsOnSelected === undefined
    ? name
    : `${name} (depends on ${describeStack(t.dependsOnSelected)})`;
}

export async function orderDestroyTargets(
  targets: DestroyTarget[],
  appStacks: AppStack[],
  synthScanStacks: CrossStackNameScope[],
  regionForStack: (stackName: string) => Promise<string>,
  logger: ConsoleLogger
): Promise<{
  targets: DestroyTarget[];
  uniqueNames: string[];
  strictRegion: Map<DestroyTarget, string>;
  describeTarget: (t: DestroyTarget) => string;
  dependentsOf: Map<DestroyTarget, DestroyTarget[]>;
}> {
  const uniqueNames = [...new Set(targets.map((t) => t.stackName))];
  if (uniqueNames.length > 1) {
    const inSet = new Set(uniqueNames);
    const edges = inferCrossStackStackDeps(synthScanStacks.filter((s) => inSet.has(s.stackName)));
    for (const t of targets) {
      if (t.synth === undefined) continue;
      for (const producer of manifestAncestors(t.synth, appStacks)) {
        if (producer.stackName === t.stackName || !inSet.has(producer.stackName)) continue;
        const producers = edges.get(t.stackName) ?? new Set<string>();
        producers.add(producer.stackName);
        edges.set(t.stackName, producers);
      }
    }
    const ordered = orderConsumersBeforeProducers(uniqueNames, edges);
    targets = ordered.flatMap((name) => targets.filter((t) => t.stackName === name));
  }

  // A name shared by two app stacks is destroyed only in the selected stack's region, never the
  // lone record's.
  const sharedAppNames = new Set(
    appStacks.map((s) => s.stackName).filter((name, i, names) => names.indexOf(name) !== i)
  );
  const strictRegion = new Map<DestroyTarget, string>();
  for (const target of targets) {
    if (!sharedAppNames.has(target.stackName) || target.synth === undefined) continue;
    strictRegion.set(target, target.synth.region ?? (await regionForStack(target.stackName)));
  }
  // Refuse two app stacks that map to one state record; an env-agnostic one can resolve onto a
  // sibling Stage's record.
  const strictBySynth = new Map(
    targets.flatMap((t) =>
      t.synth !== undefined && strictRegion.has(t) ? [[t.synth, strictRegion.get(t)!] as const] : []
    )
  );
  const strictNames = new Set([...strictBySynth.keys()].map((s) => s.stackName));
  refuseStackNameRegionCollisions(
    appStacks.filter(
      (s) => strictBySynth.has(s) || (strictNames.has(s.stackName) && s.region !== undefined)
    ),
    (s) => strictBySynth.get(s) ?? s.region,
    new Set(strictBySynth.keys())
  );
  const describeTarget = (t: DestroyTarget): string =>
    t.synth !== undefined && strictRegion.has(t)
      ? `${describeStack(t.synth)} in ${displaySafe(strictRegion.get(t)!)}`
      : displaySafe(t.stackName);

  logger.info(
    safeMsg`Found ${targets.length} stack(s) to destroy: ${targets.map((t) => describeWithDependency(t, describeTarget)).join(', ')}`
  );

  const dependentsOf = new Map<DestroyTarget, DestroyTarget[]>();
  const bySynth = new Map(targets.flatMap((t) => (t.synth ? [[t.synth, t] as const] : [])));
  for (const t of targets) {
    if (t.synth === undefined) continue;
    for (const producer of manifestAncestors(t.synth, appStacks)) {
      const pt = bySynth.get(producer);
      if (pt === undefined || pt === t) continue;
      const list = dependentsOf.get(pt) ?? [];
      list.push(t);
      dependentsOf.set(pt, list);
    }
  }

  return { targets, uniqueNames, strictRegion, describeTarget, dependentsOf };
}
