/**
 * `--from-state` under AWS Emulator (go-to-k/cdkd#6150, go-to-k/cdkd#8374):
 * one cdkd state provider per copy of the stack. cdkd's `--from-state` factory
 * is marked side-aware (`withSideAwareStateProvider`), so under
 * `--aws-emulator` cdk-local calls it once per copy and owns the rest:
 *
 * - `side: 'real'` — the copy `cdkd deploy` wrote into real AWS. Asked only
 *   in mixed mode with `--from-state`, which then names how the REAL copy was
 *   deployed. Every client the read builds runs on real AWS
 *   (`runWithRealAws`), with `--profile`.
 * - `side: 'emulator'` — the copy `cdkd deploy --aws-emulator` wrote into the
 *   emulator. cdk-local asks it beside AWS Emulator's CloudFormation (also
 *   under a bare `--from-cfn-stack`), reads the one that has the stack, and
 *   refuses when both do. In mixed mode every cdkd client defaults to the
 *   emulator (`mixedModeEmulatorOverride`), and under `--aws-emulator` alone
 *   every client does, so the plain S3 read reaches it: its state bucket
 *   resolves exactly as it did for that deploy.
 *
 * Each side reports a miss through `getLastLoadError` instead of a warning:
 * cdk-local prints one warning for the merge (real side) or the detection
 * (emulator side) with that reason in it. Warnings of a read that FOUND the
 * stack (a case-variant region pick, an unreadable nested child) still print.
 *
 * The state loader publishes and resets the PROCESS-GLOBAL `AwsClients`
 * around an emulator-side read, and cdk-local starts the two sides together,
 * so every side's read runs on one shared queue, one after the other.
 */

import type { LocalStateProvider, LocalStateRecord, StateProviderSide } from 'cdk-local';
import { AwsClients, runWithStackAwsClients } from '../utils/aws-clients.js';
import { awsClientDefaults, runWithRealAws } from '../utils/aws-client-defaults.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { describeLocalAwsFailureForWarn } from '../utils/local-aws-failure.js';
import { getLogger } from '../utils/logger.js';
import {
  S3LocalStateProvider,
  type S3LocalStateProviderOptions,
} from './s3-local-state-provider.js';

/** The label the real side's warnings start with. */
export const REAL_FROM_STATE_LABEL = '--from-state (real AWS)';
/** The label the emulator side's warnings start with. */
export const EMULATOR_FROM_STATE_LABEL = '--from-state (AWS Emulator)';

/**
 * The cause alone, for cdk-local's warning to quote: the loader's own label
 * and its generic advice ("Was it deployed via 'cdkd deploy'? Falling
 * back.") would repeat what that warning already says.
 */
export function stateMissReason(message: string, label: string): string {
  const withoutLabel = message.startsWith(`${label}: `) ? message.slice(label.length + 2) : message;
  return withoutLabel
    .replace(/\s*Was it deployed via 'cdkd deploy'\?/, '')
    .replace(/\s*Falling back\.\s*$/, '')
    .replace(/\.\s*$/, '');
}

/** Run async jobs one at a time, in call order; a failure does not stop the queue. */
function serialQueue(): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const run = tail.then(job, job);
    tail = run.catch(() => undefined);
    return run;
  };
}

/**
 * Module-global on purpose: shared by EVERY side provider in the process, the
 * two sides of one read and every workload's, because what it guards is
 * process-global too (the `AwsClients` an emulator-side read publishes). A
 * queue per provider would let two providers' reads overlap.
 */
const serial = serialQueue();

/** Where the emulator copy of a stack was found, as far as cdkd can tell. */
export type EmulatorCopySource = 'cdkd' | 'cloudformation' | 'absent';

/**
 * Per stack name, where the latest emulator-side read found the emulator copy.
 * cdk-local refuses a stack whose emulator copy two sources hold, so a hit in
 * cdkd's state means the copy IS cdkd's. A miss is told apart: the emulator's
 * CloudFormation holds the stack (cdk-local read it there), or no copy exists
 * at all. Read by `withDeployedStackName`: a nested stack's `AWS::StackName`
 * follows the source the copy was read from, not the flag, and an absent copy
 * keeps the flag's naming (go-to-k/cdkd#8374).
 */
const emulatorCopySources = new Map<string, EmulatorCopySource>();

/**
 * The source of `stackName`'s emulator copy, or `undefined` when no
 * emulator-side read ran (outside AWS Emulator, an explicit
 * `--from-cfn-stack <name>`, which asks CloudFormation only) or the
 * CloudFormation probe could not decide.
 */
export function emulatorCopySource(stackName: string): EmulatorCopySource | undefined {
  return emulatorCopySources.get(stackName);
}

/**
 * After a miss in cdkd's state, whether the emulator's CloudFormation holds
 * the stack. Asked only for a nested stack (`<root>~<id>`, read through its
 * top-level stack as cdk-local does): the one case whose `AWS::StackName`
 * depends on the source. Goes to the emulator only (the process default
 * there); `undefined` when the probe fails for any reason but "does not
 * exist".
 */
async function emulatorCfnHolds(
  stackName: string,
  region: string | undefined
): Promise<EmulatorCopySource | undefined> {
  const root = stackName.split('~')[0]!;
  const { CloudFormationClient, DescribeStacksCommand } =
    await import('@aws-sdk/client-cloudformation');
  const client = new CloudFormationClient({
    ...awsClientDefaults(),
    ...(region !== undefined && { region }),
  });
  try {
    await client.send(new DescribeStacksCommand({ StackName: root }));
    return 'cloudformation';
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    return /does not exist/.test(message) ? 'absent' : undefined;
  } finally {
    client.destroy();
  }
}

/** Test hook: forget every {@link emulatorCopySource} answer. */
export function resetEmulatorCopySources(): void {
  emulatorCopySources.clear();
}

/**
 * The reason a miss reports: the loader's TERMINAL warning (the one ending
 * "Falling back."), not an earlier informational one such as a case-variant
 * region pick.
 */
function missWarning(warnings: readonly string[]): string | undefined {
  return [...warnings].reverse().find((w) => /Falling back\.\s*$/.test(w)) ?? warnings.at(-1);
}

/**
 * cdkd's `--from-state` provider for ONE copy of the stack (cdk-local's
 * side-aware contract): every method reads that copy only.
 */
export function createSideFromStateProvider(
  opts: S3LocalStateProviderOptions,
  side: StateProviderSide
): LocalStateProvider {
  const real = side === 'real';
  const label = real ? REAL_FROM_STATE_LABEL : EMULATOR_FROM_STATE_LABEL;
  let pending: string[] = [];
  let lastLoadError: string | undefined;
  const inner = new S3LocalStateProvider({
    ...opts,
    logPrefix: label,
    // Held until the read settles: a miss's warnings become its reason, a
    // hit's print as they would have.
    warn: (message) => {
      pending.push(message);
    },
    ...(real && { scopedClients: true }),
  });
  const read = (stackName: string, synthRegion: string | undefined) =>
    real ? readOnRealAws(inner, opts, stackName, synthRegion) : inner.load(stackName, synthRegion);

  return {
    label,
    load: (stackName, synthRegion) =>
      serial(async (): Promise<LocalStateRecord | undefined> => {
        pending = [];
        lastLoadError = undefined;
        let record: LocalStateRecord | undefined;
        let failure: string | undefined;
        try {
          record = await read(stackName, synthRegion);
        } catch (err) {
          // An unreadable copy is a miss with this reason (cdk-local's
          // warning quotes it), instead of failing the command.
          // cdkd's own errors print as written; any other text is withheld at
          // warn level (logged at debug), as a raw AWS message can carry values.
          failure = describeLocalAwsFailureForWarn(err, `${label} state read`);
        }
        const warnings = pending;
        pending = [];
        if (!real) {
          let source: EmulatorCopySource | undefined = record !== undefined ? 'cdkd' : 'absent';
          if (record === undefined && stackName.includes('~')) {
            source = await emulatorCfnHolds(
              stackName,
              canonicalizeRegion(synthRegion ?? opts.region) || undefined
            );
          }
          if (source === undefined) emulatorCopySources.delete(stackName);
          else emulatorCopySources.set(stackName, source);
        }
        if (failure !== undefined) {
          for (const w of warnings) getLogger().debug(w);
          lastLoadError = stateMissReason(failure, label);
          return undefined;
        }
        if (record === undefined) {
          for (const w of warnings) getLogger().debug(w);
          const terminal = missWarning(warnings);
          if (terminal !== undefined) lastLoadError = stateMissReason(terminal, label);
          return undefined;
        }
        for (const w of warnings) getLogger().warn(w);
        return record;
      }),
    // Cross-stack references resolve from the emulator copy (cdk-local asks
    // only that side), so the real side builds none.
    buildCrossStackResolver: (region) =>
      real ? Promise.resolve(undefined) : serial(() => inner.buildCrossStackResolver(region)),
    // SSM-typed template parameters (go-to-k/cdkd#6307). cdk-local asks the
    // side the workload's SSM calls go to; the read routes by the same
    // workload's exceptions (`resolveStateTemplateSsmParameters`) in this
    // copy's region.
    resolveTemplateSsmParameters: (template) => inner.resolveTemplateSsmParameters(template),
    getLastLoadError: () => lastLoadError,
    dispose: () => inner.dispose(),
  };
}

/** The real side's read: every client it builds runs on real AWS. */
function readOnRealAws(
  inner: S3LocalStateProvider,
  opts: S3LocalStateProviderOptions,
  stackName: string,
  synthRegion: string | undefined
): Promise<LocalStateRecord | undefined> {
  return runWithRealAws(async () => {
    // A named region for the scope: every client the read builds,
    // `resolveStateBucketWithDefault`'s STS lookup included, is then one
    // built here, on real AWS.
    const region =
      canonicalizeRegion(
        opts.stackRegion ??
          opts.region ??
          synthRegion ??
          process.env['AWS_REGION'] ??
          process.env['AWS_DEFAULT_REGION']
      ) || 'us-east-1';
    // cdkd-local-role-identity: cdkd reading its OWN state record in real
    // AWS, as the `--from-state` real side always has.
    const clients = new AwsClients({
      region,
      ...(opts.profile && { profile: opts.profile }),
    });
    try {
      return await runWithStackAwsClients(clients, () => inner.load(stackName, synthRegion));
    } finally {
      clients.destroy();
    }
  });
}
