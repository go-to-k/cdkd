import type { LocalStateProvider, LocalStateRecord, StateProviderSide } from 'cdk-local';
import { AwsClients, runWithStackAwsClients } from '../utils/aws-clients.js';
import { runWithRealAws } from '../utils/aws-client-defaults.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { describeLocalAwsFailureForWarn } from '../utils/local-aws-failure.js';
import { getLogger } from '../utils/logger.js';
import {
  S3LocalStateProvider,
  type S3LocalStateProviderOptions,
} from './s3-local-state-provider.js';

export const REAL_FROM_STATE_LABEL = '--from-state (real AWS)';
export const EMULATOR_FROM_STATE_LABEL = '--from-state (AWS Emulator)';

export function stateMissReason(message: string, label: string): string {
  const withoutLabel = message.startsWith(`${label}: `) ? message.slice(label.length + 2) : message;
  return withoutLabel
    .replace(/\s*Was it deployed via 'cdkd deploy'\?/, '')
    .replace(/\s*Falling back\.\s*$/, '')
    .replace(/\.\s*$/, '');
}

function serialQueue(): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const run = tail.then(job, job);
    tail = run.catch(() => undefined);
    return run;
  };
}

/**
 * Module-global on purpose: all side reads must serialize, as emulator-side reads publish the
 * process-global AwsClients.
 */
const serial = serialQueue();

export type EmulatorCopySource = 'cdkd' | 'cloudformation' | 'absent';

const emulatorCopySources = new Map<string, EmulatorCopySource | 'miss'>();

export function emulatorCopySource(stackName: string): EmulatorCopySource | undefined {
  const source = emulatorCopySources.get(stackName);
  return source === 'miss' ? undefined : source;
}

/**
 * cdk-local sets getLastLoadError exactly when no source held the emulator copy; a successful read
 * clears it, even with no rows.
 */
export function settleEmulatorCopySource(
  stackName: string,
  record: LocalStateRecord | undefined,
  lastLoadError: string | undefined
): void {
  if (emulatorCopySources.get(stackName) !== 'miss') return;
  const served = record !== undefined && lastLoadError === undefined;
  emulatorCopySources.set(stackName, served ? 'cloudformation' : 'absent');
}

/** The loader's terminal miss warning ends "Falling back."; keep this match in sync with it. */
function missWarning(warnings: readonly string[]): string | undefined {
  return [...warnings].reverse().find((w) => /Falling back\.\s*$/.test(w)) ?? warnings.at(-1);
}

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
          failure = describeLocalAwsFailureForWarn(err, `${label} state read`);
        }
        const warnings = pending;
        pending = [];
        if (!real) emulatorCopySources.set(stackName, record !== undefined ? 'cdkd' : 'miss');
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
    buildCrossStackResolver: (region) =>
      real ? Promise.resolve(undefined) : serial(() => inner.buildCrossStackResolver(region)),
    resolveTemplateSsmParameters: (template) => inner.resolveTemplateSsmParameters(template),
    getLastLoadError: () => lastLoadError,
    dispose: () => inner.dispose(),
  };
}

function readOnRealAws(
  inner: S3LocalStateProvider,
  opts: S3LocalStateProviderOptions,
  stackName: string,
  synthRegion: string | undefined
): Promise<LocalStateRecord | undefined> {
  return runWithRealAws(async () => {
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
