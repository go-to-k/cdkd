import type { DeployEngine } from '../deploy-engine.js';
import { unsentCredentialKeysOf } from '../create-only-credential-reads.js';
import { supersededResourcesOf } from '../superseded-resources.js';
import { valueAtCoordinate } from '../secret-redaction.js';
import { matchCredentialMac, type CredentialMacMatch } from '../rotated-credential-macs.js';
import type { ResourceUpdateResult } from '../../types/resource/results.js';
import type { SupersededResourceRecord } from '../../types/state.js';

/**
 * One completed in-place write of this deploy: the paths its provider declared written whole, and
 * per held holder at one of them, whether the sent value there MACs unequal to the held credential.
 */
export interface CompletedSend {
  physicalId: string;
  resourceType: string;
  paths: ReadonlyArray<readonly string[]>;
  sentLeaves: Map<object, Promise<CredentialMacMatch>>;
}

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

const covers = (written: readonly string[], position: readonly string[]): boolean =>
  written.length <= position.length && written.every((segment, i) => segment === position[i]);

const isPosition = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((segment) => typeof segment === 'string' && segment !== '');

function heldEntriesOf(run: DeployEngine['replacementRun']): readonly SupersededResourceRecord[] {
  const rows = run.supersededHost?.supersededResources;
  const cached = run.heldEntriesCache;
  if (cached !== undefined && cached.rows === rows) return cached.held;
  const held = supersededResourcesOf(run.supersededHost).filter((e) => e.heldForCredentialReaders);
  run.heldEntriesCache = { rows, held };
  return held;
}

/**
 * Records the paths a completed in-place update's provider declared it wrote whole, less any under
 * a key left unsent or unsettled, only while the stack holds a credential-held copy. The sent leaf
 * at a held holder's position is MACed against the held credential and dropped; nothing else of it
 * is kept.
 */
export function recordCompletedSend(
  engine: Pick<DeployEngine, 'replacementRun' | 'noEchoRun' | 'logger'>,
  stackName: string,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  result: Pick<ResourceUpdateResult, 'wroteWholeValuesAt' | 'leftUnsettled' | 'withheld'>,
  sent: Record<string, unknown>
): void {
  const declared = result.wroteWholeValuesAt;
  if (declared === undefined || declared.length === 0 || resourceType === NESTED_STACK_TYPE) return;
  const run = engine.replacementRun;
  const held = heldEntriesOf(run);
  if (held.length === 0) return;
  const kept = engine.noEchoRun.noEchoMacKept.get(logicalId);
  const unsent = unsentCredentialKeysOf(engine, stackName, logicalId);
  const notTaken = new Set(
    [...(result.leftUnsettled ?? []), ...(result.withheld ?? []).map((entry) => entry.path)].map(
      (path) => path.split('.')[0]
    )
  );
  const paths = declared.filter((path) => {
    const key = path[0];
    return (
      typeof key === 'string' &&
      path.every((segment) => typeof segment === 'string') &&
      kept?.has(key) !== true &&
      unsent?.has(key) !== true &&
      !notTaken.has(key)
    );
  });
  if (paths.length === 0) return;
  const sentLeaves = new Map<object, Promise<CredentialMacMatch>>();
  for (const entry of held) {
    const hold = entry.heldForCredentialReaders!;
    const holders: unknown[] = Array.isArray(hold.holders) ? hold.holders : [];
    for (const holder of holders) {
      if (holder === null || typeof holder !== 'object') continue;
      const h = holder as Record<string, unknown>;
      if (
        h['logicalId'] !== logicalId ||
        h['physicalId'] !== physicalId ||
        h['resourceType'] !== resourceType ||
        typeof h['attribute'] !== 'string' ||
        !isPosition(h['path'])
      ) {
        continue;
      }
      const position = h['path'];
      if (!paths.some((written) => covers(written, position))) continue;
      const leaf = valueAtCoordinate(sent, position);
      const verdict: Promise<CredentialMacMatch> =
        leaf === undefined
          ? Promise.resolve('differs')
          : typeof leaf !== 'string' || leaf === ''
            ? Promise.resolve('unknown')
            : matchCredentialMac(
                {
                  logicalId: entry.logicalId,
                  physicalId: entry.state.physicalId,
                  newCredentialMacs: hold.macs,
                  newCredentialMacBinding: hold.binding,
                },
                h['attribute'],
                leaf,
                { logger: engine.logger }
              ).catch(() => 'unknown' as const);
      sentLeaves.set(holder, verdict);
    }
  }
  run.completedSends ??= new Map();
  run.completedSends.set(logicalId, { physicalId, resourceType, paths, sentLeaves });
}

/**
 * Whether this deploy completed a write of the holder's resource that wrote its recorded position
 * whole with a value MACing unequal to the held credential. A holder with no position is never
 * proven this way: a value written whole can still embed the credential.
 */
export async function sentOver(
  engine: Pick<DeployEngine, 'replacementRun'>,
  holder: object,
  identity: { logicalId: string; physicalId: string; resourceType: string }
): Promise<boolean> {
  const send = engine.replacementRun.completedSends?.get(identity.logicalId);
  if (
    send === undefined ||
    send.physicalId !== identity.physicalId ||
    send.resourceType !== identity.resourceType
  ) {
    return false;
  }
  const verdict = send.sentLeaves.get(holder);
  return verdict !== undefined && (await verdict) === 'differs';
}
