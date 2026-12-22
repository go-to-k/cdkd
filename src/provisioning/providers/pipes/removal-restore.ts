import type { UpdateContext } from '../../../types/resource.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { asRecord } from './shared.js';

/**
 * UpdatePipe merges and CFn keeps KmsKeyIdentifier/LogConfiguration on removal; but detach ('') a
 * key this deploy deletes.
 */

export const PIPE_KEPT_ON_REMOVAL = ['KmsKeyIdentifier', 'LogConfiguration'] as const;

type KeptKey = (typeof PIPE_KEPT_ON_REMOVAL)[number];

const LOG_LEVELS: ReadonlySet<string> = new Set(['OFF', 'ERROR', 'INFO', 'TRACE']);

const RESTORABLE: Record<KeptKey, (observed: unknown) => unknown> = {
  KmsKeyIdentifier: (observed) => (typeof observed === 'string' ? observed : undefined),
  LogConfiguration: (observed) => {
    const config = asRecord(observed);
    if (config === undefined) return undefined;
    if (Object.keys(config).length === 0) return config;
    const level = config['Level'];
    return typeof level === 'string' && LOG_LEVELS.has(level) ? config : undefined;
  },
};

export function keyIdOf(identifier: unknown): string | undefined {
  if (typeof identifier !== 'string' || identifier === '') return undefined;
  const arn = /^arn:[^:]+:kms:[^:]*:\d{12}:key\/(.+)$/.exec(identifier);
  if (arn) return arn[1];
  return identifier.startsWith('alias/') || identifier.startsWith('arn:') ? undefined : identifier;
}

export interface PipeKeptRemovals {
  readonly desired: Record<string, unknown>;
  readonly unsent: ReadonlySet<string>;
  readonly restored: ReadonlySet<string>;
}

export function withPipeKeptRemovals(
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  context: UpdateContext | undefined,
  warn: (message: string) => void,
  label: string
): PipeKeptRemovals {
  const desired: Record<string, unknown> = { ...properties };
  const unsent = new Set<string>();
  const restored = new Set<string>();
  if (context?.desiredFromAwsReadback === true) return { desired, unsent, restored };
  for (const key of PIPE_KEPT_ON_REMOVAL) {
    if (desired[key] !== undefined) continue;
    const unsettled = context?.unsettledProperties?.has(key) === true;
    const previous = previousProperties[key];
    if (context?.replayingState === true) {
      if (previous === undefined && !unsettled) continue;
      converge(key, context.restoredObservedProperties, 'restored');
      continue;
    }
    if (key === 'KmsKeyIdentifier' && keyLeavesWithThisDeploy(previous, unsettled, context)) {
      desired[key] = '';
      continue;
    }
    if (unsettled) {
      converge(key, context?.currentRecordObservedProperties, 'unsettled');
      continue;
    }
    if (previous !== undefined) unsent.add(key);
  }
  return { desired, unsent, restored };

  function converge(
    key: KeptKey,
    snapshot: Readonly<Record<string, unknown>> | undefined,
    arm: 'restored' | 'unsettled'
  ): void {
    const observed = snapshot?.[key];
    const value =
      observed === undefined || isRedactedRecordedValue(observed)
        ? undefined
        : RESTORABLE[key](observed);
    if (value !== undefined) {
      desired[key] = value;
      restored.add(key);
      return;
    }
    unsent.add(key);
    warn(
      safeMsg`Pipe ${label}: the ${arm === 'restored' ? 'restored template' : 'template'} declares ` +
        `no ${key} and cdkd recorded no usable pre-deploy reading of it, so the live ${key} ` +
        `stays as it is. Declare ${key} to set it.`
    );
  }
}

function keyLeavesWithThisDeploy(
  previous: unknown,
  unsettled: boolean,
  context: UpdateContext | undefined
): boolean {
  const removed = context?.removedInThisDeploy;
  if (removed === undefined) return false;
  const candidates = [
    previous,
    context?.recordObservedProperties?.['KmsKeyIdentifier'],
    unsettled ? context?.currentRecordObservedProperties?.['KmsKeyIdentifier'] : undefined,
  ];
  return candidates.some((kept) => {
    if (isRedactedRecordedValue(kept)) return false;
    const keyId = keyIdOf(kept);
    return keyId !== undefined && removed('AWS::KMS::Key', keyId) !== undefined;
  });
}

export function isUnusableKeyRefusal(error: unknown, sentKey?: string): boolean {
  if (!(error instanceof Error) || error.name !== 'ValidationException') return false;
  const refused = /:key\/([^\s]+) is (?:disabled|pending deletion)/i.exec(error.message)?.[1];
  if (refused === undefined) return false;
  if (sentKey === undefined) return true;
  if (sentKey === '') return false;
  const sentId = keyIdOf(sentKey);
  return sentId === undefined || sentId === refused;
}
