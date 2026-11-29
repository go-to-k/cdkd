import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import * as readline from 'node:readline/promises';
import { getLogger } from '../../utils/logger.js';
import { DeployCancelledError } from '../../utils/error-handler.js';
import { serializePrompt } from './confirm-prompt.js';
import {
  PATTERN_B_NAME_OPTIONS,
  PATTERN_B_NAME_PROPERTIES,
  generateResourceName,
  getExplicitSkipPrefix,
  withSkipPrefix,
  withStackScope,
} from '../../provisioning/resource-name.js';
import type { PrefixRenameDirection, StackState } from '../../types/state.js';
import type { DestructiveChange } from '../../analyzer/destructive-changes.js';

/**
 * A pending REPLACEMENT predicted by the `--no-prefix-user-supplied-names`
 * migration check. One entry per Pattern B resource in state whose
 * `physicalId` still carries the legacy `${stackName}-` prefix.
 */
export interface PendingRename {
  /** CFn logical ID (the key in `state.resources`). */
  logicalId: string;
  /** AWS resource type (one of `PATTERN_B_RESOURCE_TYPES`). */
  resourceType: string;
  /** Current physical id recorded in cdkd state (prefixed). */
  oldPhysicalId: string;
  /** Expected new physical id after the flag flips (prefix stripped). */
  newPhysicalId: string;
}

/** Where a type's physical id carries the physical name. */
interface PhysicalNameShape {
  /** The name the id carries, or `undefined` when the id is not in this shape. */
  nameOf: (physicalId: string) => string | undefined;
  /** The same id under another name. */
  withName: (physicalId: string, name: string) => string;
}

const NAME_IS_ID: PhysicalNameShape = { nameOf: (id) => id, withName: (_id, name) => name };

/**
 * go-to-k/cdkd#7316: the Pattern B types whose provider `update()` re-derives
 * the physical name and re-creates the resource when it differs from the
 * recorded one (`iam-role/update.ts`, `iam-managed-policy/update.ts`), and how
 * each one's physical id carries the name. The other Pattern B types keep the
 * recorded name on every update (IAM `UpdateUser` / `UpdateGroup` send only a
 * new path, an instance profile cannot be renamed, and an ELBv2 load balancer
 * or target group update never reads the name), so the prefix migration
 * replaces none of them and none is flagged.
 *
 * A managed policy's id is its ARN, `arn:<partition>:iam::<account>:policy/<path><name>`:
 * the name is the segment after the last `/`, as `derivePolicyNameFromArn`
 * reads it.
 */
const RENAMED_ON_UPDATE: ReadonlyMap<string, PhysicalNameShape> = new Map([
  ['AWS::IAM::Role', NAME_IS_ID],
  [
    'AWS::IAM::ManagedPolicy',
    {
      nameOf: (arn: string) => {
        if (!arn.startsWith('arn:') || !arn.includes(':policy/')) return undefined;
        return arn.split('/').at(-1);
      },
      withName: (arn: string, name: string) => [...arn.split('/').slice(0, -1), name].join('/'),
    },
  ],
]);

/**
 * Inspect `state` and return the list of Pattern B resources whose
 * physical name starts with `${stackName}-` AND was originally given a
 * user-supplied physical name (state's recorded `properties[<NameField>]`
 * is set). These are the resources whose next update under the v0.94.0
 * default REPLACES them, because the new template intent is the unprefixed
 * user-supplied name. The deploy surfaces them via
 * {@link promptMigrationConfirm} before any provider call runs, and the
 * diff each of them plans as an UPDATE marks it a replacement
 * ({@link prefixRenameIdsForPlan}). Only the types in
 * {@link RENAMED_ON_UPDATE} are considered, and the name is read out of the
 * physical id (a managed policy's ARN) before it is compared
 * (go-to-k/cdkd#7316).
 *
 * **Why the user-supplied gate** (load-bearing): Pattern B types accept
 * BOTH user-supplied names (`new iam.Role(this, 'X', { roleName: 'foo' })`)
 * AND auto-generated logical-id-fallback names (`new iam.Role(this, 'X')`).
 * Pre-v0.94 the prefix was applied to BOTH. Post-v0.94 the prefix is
 * applied only to the auto-generated path; user-supplied names are taken
 * verbatim. So:
 *
 *   - User-supplied name in pre-v0.94 state (`Properties.RoleName: 'foo'`,
 *     physicalId `MyStack-foo` = `${stackName}-${userName}`) → next deploy
 *     computes `foo` → REPLACE pending. Flag.
 *   - Auto-generated name in pre-v0.94 state (no `Properties.RoleName`,
 *     physicalId `MyStack-MyConstructRoleF44D44CF`) → next deploy
 *     STILL computes `MyStack-MyConstructRoleF44D44CF` (`userSupplied:
 *     false` keeps the prefix regardless of the v0.94.0 default flip).
 *     NO REPLACE pending. Do NOT flag.
 *   - User-supplied name that itself starts with `${stackName}-`
 *     (`Properties.RoleName: 'MyStack-role'`, physicalId `MyStack-role`,
 *     a very common `\`${id}-role\`` convention) → post-v0.94 takes the
 *     name verbatim, so physicalId already equals the post-v0.94 name →
 *     NO rename, NO REPLACE pending. Do NOT flag.
 *
 * The discriminator recomputes BOTH name forms for the recorded
 * user-supplied name through the SAME `generateResourceName` pipeline the
 * provider used (sanitize bad chars + collapse hyphens + hash-suffix
 * truncate past maxLength) — `legacyName` (prefix applied) and `newName`
 * (`withSkipPrefix(true)`, prefix dropped). It skips when
 * `physicalId === newName` (already migrated / verbatim), and flags only
 * when `physicalId === legacyName && legacyName !== newName`. Comparing
 * generated forms (not a naive `${stackName}-` concat / strip) is
 * load-bearing for names that needed sanitization (`my_role` ->
 * `my-role`) or truncation, which a string concat would mis-compare.
 *
 * Both the naive prefix-startsWith check (false-positive on every
 * auto-generated name) AND the blind prefix-strip (false-positive on a
 * user name that starts with the stack name, blocking routine in-place
 * updates) are closed here.
 *
 * Pattern A resources are intentionally NOT considered — they never got
 * the prefix on a user-supplied name to begin with, so the flag is a
 * no-op for them.
 *
 * Returns an empty array when state is `undefined` (first-time deploy
 * with no existing state — nothing to migrate), when no resource is of
 * a Pattern B type, when every Pattern B resource is already unprefixed
 * (e.g. the stack was originally deployed with the flag on), OR when
 * every prefix-style Pattern B resource is auto-generated (the common
 * case for stacks that never opted into user-supplied names).
 */
export function findPendingPrefixRenames(
  stackName: string,
  state: StackState | undefined,
  /**
   * go-to-k/cdkd#7324: the other direction, for a run that keeps the prefix
   * (`--prefix-user-supplied-names`): a declared name recorded as written,
   * which this run's provider re-derives as `<stack>-<name>`.
   */
  { toPrefixed = false }: { toPrefixed?: boolean } = {}
): PendingRename[] {
  if (!state) return [];

  const out: PendingRename[] = [];

  for (const [logicalId, resource] of Object.entries(state.resources)) {
    // go-to-k/cdkd#7316: only a type whose `update()` re-derives its name.
    const shape = RENAMED_ON_UPDATE.get(resource.resourceType);
    if (shape === undefined) continue;
    if (typeof resource.physicalId !== 'string') continue;
    const recordedName = shape.nameOf(resource.physicalId);
    // No raw `${stackName}-` pre-filter: a nested child's scope name
    // `Parent~Child` is sanitized to `Parent-Child-` in the name it generated,
    // so only the exact `legacyName` comparison below decides.
    if (recordedName === undefined) continue;

    // Gate on user-supplied. The deploy engine only drops the prefix
    // for resources whose name property was explicitly set in CDK
    // code. State records this as `properties[<NameField>]`. Empty
    // string or undefined means the resource went through the
    // logical-id fallback path — prefix kept regardless of the
    // v0.94.0 default flip — no REPLACE pending.
    const nameProperty = PATTERN_B_NAME_PROPERTIES[resource.resourceType];
    if (!nameProperty) continue; // defensive: should be set for every Pattern B type
    const userSuppliedName = resource.properties?.[nameProperty];
    if (typeof userSuppliedName !== 'string' || userSuppliedName === '') continue;

    const nameOptions = PATTERN_B_NAME_OPTIONS[resource.resourceType];
    if (!nameOptions) continue; // defensive: should be set for every Pattern B type

    // Recompute BOTH physical-name forms for the recorded user-supplied name
    // through the SAME `generateResourceName` pipeline the provider used
    // (sanitize bad chars + collapse hyphens + hash-suffix truncate past
    // maxLength), so a name that needed sanitization (`my_role` -> `my-role`)
    // or truncation is compared EXACTLY — not via a naive prefix concat/strip.
    //
    //   - legacyName: pre-v0.94 form (stack-name prefix applied). Pinned with
    //                 `withSkipPrefix(false)`: the gate runs INSIDE deploy's
    //                 `withSkipPrefix(skipPrefix, …)` scope, and inheriting a
    //                 `true` there made this the bare name, so the warning
    //                 never fired.
    //   - newName:    post-v0.94 form (`withSkipPrefix(true)` drops the prefix
    //                 on a user-supplied name) — what the next deploy targets.
    // Declared names only (`userSupplied: true`), which the stack instance id
    // never enters (go-to-k/cdkd#5064): no id is needed in the scope.
    const scope = { stackName, stackInstanceId: undefined, nameGenerations: undefined };
    const legacyName = withStackScope(scope, () =>
      withSkipPrefix(false, () =>
        generateResourceName(userSuppliedName, { ...nameOptions, userSupplied: true })
      )
    );
    const newName = withStackScope(scope, () =>
      withSkipPrefix(true, () =>
        generateResourceName(userSuppliedName, { ...nameOptions, userSupplied: true })
      )
    );

    // No rename pending when the resource is ALREADY in its post-v0.94 form.
    // This is the load-bearing false-positive guard: a user-supplied name that
    // merely starts with `${stackName}-` (e.g. `roleName: \`${id}-role\``, a
    // very common convention) was deployed verbatim, so its physicalId already
    // equals `newName`. The old code blindly stripped the prefix, mis-predicted
    // `MyStack-role` -> `role`, and forced a spurious REPLACEMENT prompt that
    // hard-failed every in-place update in non-interactive runs.
    // `toPrefixed` swaps the two forms: the recorded name is the unprefixed one
    // and the run derives the prefixed one.
    const [fromName, toName] = toPrefixed ? [newName, legacyName] : [legacyName, newName];
    if (recordedName === toName) continue;

    // A REPLACE pends only when the recorded name is the genuine legacy
    // auto-prefixed form AND that differs from the new (unprefixed) form.
    if (recordedName !== fromName) continue;
    if (legacyName === newName) continue; // prefix made no difference — nothing to migrate

    out.push({
      logicalId,
      resourceType: resource.resourceType,
      oldPhysicalId: resource.physicalId,
      newPhysicalId: shape.withName(resource.physicalId, toName),
    });
  }

  return out;
}

/**
 * go-to-k/cdkd#7316: the logical ids of `stackName`'s pending renames, with
 * the way each one's name moves, for the diff calculator to mark each one it
 * plans as an UPDATE a replacement the engine makes create-first
 * (`markPrefixRenames`, go-to-k/cdkd#7324), or `undefined` when none pends.
 * The run's scope (`withSkipPrefix`, which `cdkd deploy` and `cdkd diff` set
 * from `--prefix-user-supplied-names` and its env / cdk.json spellings) picks
 * the direction: by default a name an earlier run prefixed drops the prefix;
 * a run that keeps the prefix adds it to a name recorded as written, as its
 * provider derives it (go-to-k/cdkd#7324).
 *
 * Every stack, a nested child included: its engine derives names in the same
 * scope. From records alone, no AWS call.
 */
export function prefixRenameIdsForPlan(
  stackName: string,
  state: StackState | undefined
): ReadonlyMap<string, PrefixRenameDirection> | undefined {
  // Outside a naming scope (no deploy or diff chose one) nothing is planned.
  const skipPrefix = getExplicitSkipPrefix();
  if (skipPrefix === undefined) return undefined;
  const toPrefixed = !skipPrefix;
  const direction: PrefixRenameDirection = toPrefixed ? 'adds-prefix' : 'drops-prefix';
  const ids = findPendingPrefixRenames(stackName, state, { toPrefixed }).map((r) => r.logicalId);
  return ids.length > 0 ? new Map(ids.map((id) => [id, direction])) : undefined;
}

/**
 * Print a warning listing every pending REPLACEMENT and (unless
 * `opts.yes`) prompt the user for confirmation. Returns `true` when
 * the deploy should proceed, `false` when the user declined.
 *
 * `opts.yes` short-circuits the prompt and returns `true` (the warning
 * is still printed so the side effect remains visible in non-interactive
 * runs / CI logs).
 *
 * The prompt defaults to `N` because the side effect is a destructive
 * REPLACEMENT — mirrors `cdkd destroy --remove-protection`'s flipped
 * default for the same reason.
 */
export async function promptMigrationConfirm(
  renames: PendingRename[],
  opts: { yes?: boolean }
): Promise<boolean> {
  if (renames.length === 0) return true;

  const logger = getLogger();
  logger.warn('');
  logger.warn(
    `WARNING: --no-prefix-user-supplied-names will REPLACE ${renames.length} ` +
      `resource(s) whose AWS physical name is still prefixed with the stack name:`
  );
  for (const r of renames) {
    logger.warn(
      `  - ${r.logicalId} (${r.resourceType}): from ${displayPhysicalId(r.resourceType, r.oldPhysicalId)} to ${displayPhysicalId(r.resourceType, r.newPhysicalId)}`
    );
  }
  logger.warn(
    'These resources will be REPLACED because the new naming convention drops ' +
      'the stack-name prefix.'
  );

  if (opts.yes) return true;

  // Non-TTY guard: reject explicitly rather than hanging on a closed
  // stdin or silently treating EOF as decline. CI runs without `--yes`
  // would otherwise look like a successful skipped-deploy; surface the
  // misconfiguration with an actionable error instead.
  if (process.stdin.isTTY !== true) {
    throw new Error(
      '--no-prefix-user-supplied-names migration confirm prompt cannot run in a ' +
        'non-interactive environment. Pass --yes / -y to confirm the REPLACEMENT, ' +
        'or run the deploy from a real terminal.'
    );
  }

  // Serialized with the other per-stack prompts: stacks deploy concurrently.
  return serializePrompt(async () => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      const answer = await rl.question('\nContinue? (y/N): ');
      const trimmed = answer.trim().toLowerCase();
      if (trimmed === 'y' || trimmed === 'yes') return true;
      logger.info('Deploy cancelled — no resources modified.');
      return false;
    } finally {
      rl.close();
    }
  });
}

/** The engine hooks {@link createPrefixMigrationGate} builds. */
export interface PrefixMigrationGate {
  /** `DeployEngineOptions.onCurrentStateLoaded`: finds the pending renames. */
  stateLoaded: (stackName: string, state: StackState | undefined) => Promise<void>;
  /** `DeployEngineOptions.onDestructivePlan`: warns and asks about the ones the plan replaces. */
  destructivePlan: (
    stackName: string,
    destructive: readonly DestructiveChange[],
    stage?: 'late'
  ) => Promise<void>;
  /**
   * `DeployEngineOptions.destructivePlanPrompted`: whether the plan-time
   * question was asked (it may have waited on the user), so the engine reads
   * its generated-name lookups again, as after `--require-approval`'s.
   */
  prompted: (stackName: string) => boolean;
}

/**
 * Build the engine hooks that run the prefix-migration check, or `undefined`
 * when the check is inactive (`skipPrefix === false`, i.e. the user opted
 * back in to legacy prefixing).
 *
 * Why a gate rather than a pre-lock `getState`: prefix-skipping has been the
 * default since v0.94.0, so the previous shape issued an S3 GET on EVERY
 * deploy of EVERY stack — including brand-new stacks with no state at all —
 * and the deploy engine then read the very same object again immediately
 * after taking the lock. Running on the engine's post-lock state read reuses
 * that read, and no concurrent deploy can mutate the state between the check
 * and the diff it predicts.
 *
 * go-to-k/cdkd#7316: the warning and the question come at the PLAN
 * (`onDestructivePlan`, after the diff, before any provider call), for the
 * pending renames the plan replaces: the diff marks each one it updates
 * (`markPrefixRenames`). A pending rename the plan leaves unchanged is not
 * renamed by this deploy, so it is not asked about; before, every one was,
 * and a non-interactive deploy that changed none of them was refused. At
 * the `late` stage (a replacement only AWS proved, mid-deploy, such as a
 * `NoEcho` value the plan could not read) a rename not yet listed is warned
 * about without the question: the deploy is already under way, and
 * `--require-approval` asks its own late question.
 *
 * Declining the prompt raises {@link DeployCancelledError}, which the deploy
 * CLI unwinds quietly (no error output, no FAILED run event).
 *
 * The gate is scoped to `stackName`: nested-stack children inherit the parent
 * engine's option object, and the check is deliberately top-level-only (it was
 * never applied to children).
 */
export function createPrefixMigrationGate(opts: {
  stackName: string;
  skipPrefix: boolean;
  yes?: boolean;
}): PrefixMigrationGate | undefined {
  if (!opts.skipPrefix) return undefined;
  let pending: PendingRename[] = [];
  let asked = false;
  return {
    stateLoaded: async (gateStackName, state) => {
      if (gateStackName !== opts.stackName) return;
      pending = findPendingPrefixRenames(opts.stackName, state);
    },
    prompted: (gateStackName) => gateStackName === opts.stackName && asked,
    destructivePlan: async (gateStackName, destructive, stage) => {
      if (gateStackName !== opts.stackName) return;
      // A ceiling (`MAY_REPLACE`) is replaced, so renamed, if the deploy updates it.
      const replaced = new Set(
        destructive
          .filter(
            (c) =>
              c.stackName === opts.stackName &&
              (c.impact === 'WILL_REPLACE' || c.impact === 'MAY_REPLACE')
          )
          .map((c) => c.logicalId)
      );
      const renames = pending.filter((r) => replaced.has(r.logicalId));
      if (renames.length === 0) return;
      // Each rename is listed once.
      pending = pending.filter((r) => !replaced.has(r.logicalId));
      if (stage === 'late') {
        await promptMigrationConfirm(renames, { yes: true });
        return;
      }
      asked = opts.yes !== true;
      const proceed = await promptMigrationConfirm(renames, {
        ...(opts.yes !== undefined && { yes: opts.yes }),
      });
      if (!proceed) {
        throw new DeployCancelledError();
      }
    },
  };
}
