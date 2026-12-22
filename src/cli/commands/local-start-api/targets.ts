import { getLogger } from '../../../utils/logger.js';
import { safeStringify } from '../../../utils/aws-failure-text.js';
import { stackForConstructPath } from '../../cdk-path.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import { matchStacks } from '../../stack-matcher.js';
import {
  getActiveWorkloadAwsWiring,
  topLevelStacks,
  withNestedDescendants,
} from 'cdk-local/internal';
import { plainOrDescribed } from '../../../utils/pasteable-command.js';

/**
 * Use `safeStringify`: `String()` can throw, and a throw inside an `uncaughtException` listener
 * skips shutdown.
 */
export function installFatalShutdownHandlers(
  logger: Pick<ReturnType<typeof getLogger>, 'error'>,
  shutdown: (signal: string, exitCode: number) => Promise<void>
): void {
  process.on('uncaughtException', (err) => {
    logger.error(
      `Uncaught exception: ${err instanceof Error ? (err.stack ?? err.message) : safeStringify(err)}`
    );
    void shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    logger.error(
      `Unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : safeStringify(reason)}`
    );
    void shutdown('unhandledRejection', 1);
  });
}

/**
 * The stack pattern a positional start-api target implies, or `undefined`
 * when the target has no `/` (a bare logical id leaves the single-stack
 * auto-pick untouched).
 *
 * It is the STACK whose display path is the LONGEST prefix of the target: a
 * stack under a CDK Stage displays as `MyStage/Api`, so the target's first
 * segment is the Stage id and never names a stack (go-to-k/cdkd#3953). The
 * stack itself is returned, not its name: re-matching a physical name could
 * select a second stack sharing it (a Stage deployed to two environments).
 * A head no stack path prefixes -- a wildcard -- is still returned as a
 * pattern for `matchStacks`.
 *
 * @internal exported for unit tests.
 */
export function targetStackHint(
  target: string | undefined,
  stacks: readonly StackInfo[]
): StackInfo | string | undefined {
  if (target?.includes('/') !== true) return undefined;
  const stack = stackForConstructPath(target, stacks);
  if (stack === undefined) return target.slice(0, target.indexOf('/'));
  // On a tie (shared physical name) return the name, so every such stack is selected and then
  // refused, not just the first.
  return stackForConstructPath(target, [...stacks].reverse()) === stack ? stack : stack.stackName;
}

/**
 * Match the `--stack` pattern (or single-stack auto-detect) to a list
 * of stacks the route-discovery walks. Mirrors the deploy/diff matcher
 * routing rules.
 *
 * @internal exported for unit tests.
 */
export function pickTargetStacks(
  stacks: StackInfo[],
  pattern: string | undefined,
  cfnStackFallback?: string,
  targetFallback?: StackInfo | string
): StackInfo[] {
  const effective = pattern ?? cfnStackFallback ?? targetFallback;
  if (effective !== undefined && typeof effective !== 'string') {
    return withNestedDescendants([effective], stacks);
  }
  const top = topLevelStacks(stacks);
  if (effective) {
    // Dedupe by identity: stacks sharing a physical name must all be selected so they are refused,
    // not silently dropped.
    const named = matchStacks(top, [effective], { dedupe: 'identity' });
    const matched =
      named.length > 0
        ? named
        : matchStacks(
            stacks.filter((s) => s.nestedStack !== undefined),
            [effective],
            { dedupe: 'identity' }
          );
    return withNestedDescendants(matched, stacks);
  }
  if (top.length === 1) return stacks;
  if (stacks.length === 0) return [];
  throw new Error(
    `Multi-stack app: pass --stack '<name>', --from-cfn-stack '<name>', or a stack-qualified target like "<StackName>/<construct>" to pick a target. Available stacks: ${top.map((s) => plainOrDescribed(s.stackName, 'stack name')).join(', ')}.`
  );
}

/**
 * Decide whether the `--from-cfn-stack <name>` redundancy tip should
 * fire for the current invocation. Fires only when:
 *  - `fromCfnStack` is a non-empty STRING (explicit value, not bare `true`)
 *  - exactly ONE stack is routed
 *  - the explicit value equals the routed stack's `stackName`
 *
 * Extracted as a pure function so it can be unit-tested without booting
 * the full server. See improvement A in the start-api UX PR.
 *
 * @internal exported for unit tests.
 */
export function shouldEmitFromCfnRedundancyTip(
  fromCfnStack: string | boolean | undefined,
  routedStackNames: readonly string[]
): boolean {
  if (typeof fromCfnStack !== 'string') return false;
  if (fromCfnStack.length === 0) return false;
  if (routedStackNames.length !== 1) return false;
  return fromCfnStack === routedStackNames[0];
}

/**
 * One-shot wrapper around `shouldEmitFromCfnRedundancyTip` for the
 * `--watch` hot-reload path. `synthesizeAndBuild` re-runs on every
 * reload firing, so without a gate the tip would re-emit on every
 * reload — noisy. This helper consults the caller-supplied ref:
 *  - If the predicate fires AND the ref is still `false`, calls `emit`
 *    and flips the ref to `true`.
 *  - On subsequent invocations the ref is `true` and the helper is a
 *    no-op for the rest of the ref's lifetime.
 *  - When the predicate does NOT fire (no `--from-cfn-stack` value /
 *    intentionally-different value / multi-stack run), the ref stays
 *    `false` so a future reload whose synthesized stacks change in a
 *    way that DOES make the value redundant still emits the tip once.
 *
 * The ref is owned by `localStartApiCommand` (one per server boot), so
 * independent server invocations get independent flags.
 *
 * @internal exported for unit tests.
 */
export function tryEmitFromCfnRedundancyTipOnce(
  fromCfnStack: string | boolean | undefined,
  routedStackNames: readonly string[],
  emittedRef: { value: boolean },
  emit: (routedStackName: string) => void
): void {
  if (emittedRef.value) return;
  if (!shouldEmitFromCfnRedundancyTip(fromCfnStack, routedStackNames)) return;
  const routedStackName = routedStackNames[0];
  if (routedStackName === undefined) return;
  emit(routedStackName);
  emittedRef.value = true;
}

/**
 * The `--from-cfn-stack` value the redundancy tip judges: none under AWS
 * Emulator, where the bare flag is NOT the same read as the routed stack's
 * name. The bare flag detects the emulator copy (cdkd's state or
 * CloudFormation); an explicit name reads CloudFormation only
 * (go-to-k/cdkd#8374).
 *
 * @internal exported for unit tests.
 */
export function fromCfnStackForRedundancyTip(
  fromCfnStack: string | boolean | undefined
): string | boolean | undefined {
  const wiring = getActiveWorkloadAwsWiring();
  return wiring?.mode === 'emulator' || wiring?.mixed !== undefined ? undefined : fromCfnStack;
}
