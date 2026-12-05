/**
 * go-to-k/cdkd#7710: `cdkd destroy` and the creates only the stack's
 * create-token ledger names.
 *
 * `deleteState` deletes the ledger with the record, and the ledger can be the
 * ONLY record of a create a deploy sent and was killed before saving (an EFS
 * file system, an FSx file system, a CloudFront origin access identity). So
 * before either destroy path deletes the record, each such create is settled:
 * found by its create token and deleted through its provider, or let go of
 * when its `DeletionPolicy` keeps it. One that cannot be settled keeps the
 * record and the ledger, as `cdkd rollback` does (`rollback/ledger-hold.ts`),
 * and the next `cdkd deploy` takes the resource back by its token.
 */
import {
  ADOPTING_CREATE_BASE,
  LEDGER_TOKEN_RESOURCE_TYPES,
  ledgerForStack,
  type CreateTokenLedgerBackend,
} from '../../../provisioning/providers/create-token-ledger.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../provisioning/register-providers.js';
import type { DeleteContext } from '../../../provisioning/region-check.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import type { SentCreateToken } from '../../../state/create-token-ledger.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../types/resource.js';
import { shouldRetainResource, type StackState } from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displaySafe, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, plainOrDescribed, proseQuoted } from '../../../utils/pasteable-command.js';
import type { DeleteResourceFrame } from './delete-resource.js';
import type { DestroyLogger, DestroyRunnerContext, DestroyRunnerResult } from './types.js';

/** A provider that finds the resources holding a ledger's create token. */
interface TokenLookup {
  findByCreateToken(resourceType: string, token: string): Promise<string[]>;
}

function findsByToken(provider: unknown): provider is ResourceProvider & TokenLookup {
  return (
    typeof provider === 'object' &&
    provider !== null &&
    typeof (provider as Partial<TokenLookup>).findByCreateToken === 'function'
  );
}

/** What {@link ledgerOnlyCreatesKeepRecord} reads. */
export interface LedgerOnlyCreatesFrame {
  ctx: Pick<DestroyRunnerContext, 'noEchoReresolver' | 'removeProtection' | 'stackDestroy'> & {
    stateBackend: CreateTokenLedgerBackend;
  };
  stackName: string;
  region: string;
  /** See {@link idsNamedAtStart}. */
  named: ReadonlySet<string>;
  /** The stack region's provider for a type (the destroy's registry). */
  providerFor: (resourceType: string) => ResourceProvider | Promise<ResourceProvider>;
  isInterrupted: () => boolean;
  logger: Pick<DestroyLogger, 'info' | 'warn' | 'debug'>;
  result: Pick<DestroyRunnerResult, 'deletedCount' | 'retainedCount' | 'skippedCount'>;
}

/**
 * The logical ids the record named when this destroy started -- its rows,
 * rollback-orphan records and superseded rows -- and those the destroy's
 * journaled orphans name. The destroy deleted or kept each of them through
 * that record, so a ledger entry of one names nothing left to find.
 */
export function idsNamedAtStart(
  state: Pick<StackState, 'resources' | 'orphans' | 'supersededResources'> | undefined,
  journaled: { segments: ReadonlyArray<{ ops: ReadonlyArray<{ logicalId: string }> }> }
): Set<string> {
  const named = new Set(Object.keys(state?.resources ?? {}));
  for (const row of [
    ...(Array.isArray(state?.orphans) ? state.orphans : []),
    ...(Array.isArray(state?.supersededResources) ? state.supersededResources : []),
  ] as unknown[]) {
    const id = (row as { logicalId?: unknown } | null)?.logicalId;
    if (typeof id === 'string') named.add(id);
  }
  for (const segment of journaled.segments) for (const op of segment.ops) named.add(op.logicalId);
  return named;
}

/**
 * A provider lookup for the empty-record path, which runs before the destroy
 * builds its registry: built on first use, inside the stack's AWS scope the
 * runner entered, so each provider captures the stack's region.
 */
export function lazyProviderFor(): (resourceType: string) => Promise<ResourceProvider> {
  let registry: Promise<ProviderRegistry> | undefined;
  return async (resourceType) => {
    registry ??= loadProviderClasses().then((classes) => {
      const built = new ProviderRegistry();
      registerAllProviders(built, classes);
      return built;
    });
    return (await registry).getProviderFor({ resourceType, provisionedBy: 'sdk' }).provider;
  };
}

/**
 * {@link ledgerOnlyCreatesKeepRecord} for the main destroy path, once its
 * deletes left nothing else to keep the record for: the stack region's
 * registry, the stack lock's interrupt.
 */
export function ledgerKeepsDestroyedRecord(
  frame: Pick<
    DeleteResourceFrame,
    'ctx' | 'state' | 'stackName' | 'logger' | 'result' | 'lock' | 'destroyProviderRegistry'
  >,
  region: string,
  journaled: Parameters<typeof idsNamedAtStart>[1]
): Promise<boolean> {
  const { ctx, state, stackName, logger, result, lock, destroyProviderRegistry } = frame;
  return ledgerOnlyCreatesKeepRecord({
    ctx,
    stackName,
    region,
    named: idsNamedAtStart(state, journaled),
    providerFor: (resourceType) =>
      destroyProviderRegistry.getProviderFor({ resourceType, provisionedBy: 'sdk' }).provider,
    isInterrupted: () => lock.interrupted,
    logger,
    result,
  });
}

/** One create left to settle: why it was not, or `undefined` once it was. */
type Settled = string | undefined;

/**
 * Settle each create the ledger names and the record did not; `true` when one
 * could not be settled, so the record and the ledger are kept (warned, and
 * counted in `skippedCount`, so the stack is reported not fully destroyed).
 * A ledger that cannot be read keeps them too. Runs under the stack lock.
 */
export async function ledgerOnlyCreatesKeepRecord(frame: LedgerOnlyCreatesFrame): Promise<boolean> {
  const { ctx, stackName, region, named, logger } = frame;
  const ledger = ledgerForStack(ctx.stateBackend, stackName, region);
  let sent: Record<string, SentCreateToken>;
  try {
    sent = await ledger.sentEntries();
  } catch (error) {
    logger.debug(safeMsg`Create-token ledger read failed: ${describeAwsFailure(error).summary}`);
    return keep(
      frame,
      'the create-token ledger could not be read, so whether it names a create no state record names is unknown.',
      1
    );
  }
  // A name-adopting create's intent is not one: its resource holds the
  // deterministic name, which the next create of it meets (go-to-k/cdkd#4705).
  const candidates = Object.entries(sent).filter(
    ([id, entry]) => !named.has(id) && !entry.base.startsWith(ADOPTING_CREATE_BASE)
  );
  if (candidates.length === 0) return false;
  const unsettled = new Map<string, string>();
  for (const [logicalId, entry] of candidates) {
    const why: Settled = frame.isInterrupted()
      ? 'the destroy was interrupted first'
      : await settle(frame, logicalId, entry.token);
    if (why !== undefined) unsettled.set(logicalId, why);
  }
  if (unsettled.size === 0) return false;
  // The record and the ledger stay: every other entry goes (each names a
  // resource this destroy deleted or kept), so the deploy the warning names
  // takes back only these. A failed write leaves those entries; that deploy
  // may then hand a kept resource back to the stack, which a later destroy
  // keeps again.
  const settled = Object.keys(sent).filter((id) => !unsettled.has(id));
  if (settled.length > 0 && !(await ledger.letGo(settled))) {
    logger.debug('Could not let go of the settled create-token ledger entries');
  }
  const list = [...unsettled].map(([id, why]) => `${plainOrDescribed(id, 'logical id')} (${why})`);
  return keep(
    frame,
    `the create-token ledger names creates no state record names, and these could not be settled: ${list.join('; ')}.`,
    unsettled.size
  );
}

/** Settle one create the ledger alone names; see {@link ledgerOnlyCreatesKeepRecord}. */
const KNOWN_DELETION_POLICIES: ReadonlySet<string> = new Set([
  'Delete',
  'Retain',
  'RetainExceptOnCreate',
  'Snapshot',
]);

async function settle(
  frame: LedgerOnlyCreatesFrame,
  logicalId: string,
  token: string
): Promise<Settled> {
  const { ctx, logger, result } = frame;
  const template: CloudFormationTemplate | undefined = ctx.noEchoReresolver?.templateOf(
    frame.stackName
  );
  if (template === undefined) return 'no synthesized template of this stack is at hand';
  const declared: unknown = template.Resources?.[logicalId];
  const resourceType = (declared as { Type?: unknown } | null | undefined)?.Type;
  if (typeof resourceType !== 'string') return 'the synthesized template does not declare it';
  if (!LEDGER_TOKEN_RESOURCE_TYPES.has(resourceType)) {
    return safeMsg`the template declares it as ${resourceType}, which takes no create token`;
  }
  const policy = (declared as { DeletionPolicy?: unknown }).DeletionPolicy;
  // A value cdkd does not know (a typo, a non-string) fails closed: it might
  // have meant Retain.
  if (policy !== undefined && !KNOWN_DELETION_POLICIES.has(policy as string)) {
    return safeMsg`the template's DeletionPolicy for it (${String(policy)}) is not one cdkd knows`;
  }
  // `RetainExceptOnCreate` keeps it too: destroy treats it as `Retain`
  // (`shouldRetainResource`, delete-resource.ts), as CloudFormation's
  // DeleteStack does -- the "on create" exception is a failed create's
  // rollback, and this is a stack deletion.
  if (shouldRetainResource(typeof policy === 'string' ? (policy as 'Retain') : undefined)) {
    logger.info(
      safeMsg`  ⊘ ${logicalId} (${resourceType}), which only the create-token ledger named, retained — DeletionPolicy: ${String(policy)}`
    );
    result.retainedCount++;
    return undefined;
  }
  if (resourceType === 'AWS::FSx::FileSystem') {
    return 'an FSx file system cannot be found by the client request token it was created with';
  }
  let ids: string[];
  try {
    const provider = await frame.providerFor(resourceType);
    if (!findsByToken(provider)) return 'its provider cannot find it by its create token';
    ids = await provider.findByCreateToken(resourceType, token);
    for (const physicalId of ids) {
      if (frame.isInterrupted()) return 'the destroy was interrupted first';
      const deleteContext: DeleteContext = {
        expectedRegion: frame.region,
        ...(ctx.removeProtection === true && { removeProtection: true }),
        ...(ctx.stackDestroy === true && { stackDestroy: true }),
      };
      try {
        await provider.delete(logicalId, physicalId, resourceType, undefined, deleteContext);
      } catch (error) {
        return safeMsg`the delete of ${displayPhysicalId(resourceType, physicalId)} failed: ${describeAwsFailure(error).summary}`;
      }
      result.deletedCount++;
      logger.info(
        safeMsg`  ✓ Deleted ${logicalId} (${resourceType} ${displayPhysicalId(resourceType, physicalId)}), which only the create-token ledger named`
      );
    }
  } catch (error) {
    // Never "not found": a lookup that failed cannot tell the token is unheld.
    return safeMsg`the lookup by its create token failed: ${describeAwsFailure(error).summary}`;
  }
  if (ids.length === 0) {
    logger.debug(safeMsg`No ${resourceType} holds ${logicalId}'s create token; nothing to delete`);
  }
  return undefined;
}

function keep(
  frame: Pick<LedgerOnlyCreatesFrame, 'stackName' | 'region' | 'logger' | 'result'>,
  why: string,
  count: number
): true {
  frame.result.skippedCount += count;
  frame.logger.warn(
    safeMsg`Stack ${displayStackName(frame.stackName)} (${displaySafe(frame.region, { asciiOnly: true })}): state kept, with its create-token ledger: ${why} Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} next, with an app that declares them, which takes such a resource back by its create token; then ${proseQuoted(cdkdRemedy('cdkd destroy'))} again. Deleting the state now would drop the ledger, and with it the only record of that resource.`
  );
  return true;
}
