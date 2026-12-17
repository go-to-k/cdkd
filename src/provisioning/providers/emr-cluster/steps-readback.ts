/**
 * `AWS::EMR::Cluster` `Steps` and `BootstrapActions` drift read-back
 * (go-to-k/cdkd#8510), each read only when the template declares it.
 *
 * MEASURED (us-east-1, 2026-12-17, one emr-7.14.0 cluster created by
 * `RunJobFlow`): `ListSteps` lists the cluster's steps newest first, every
 * step submitted after creation (`AddJobFlowSteps`) included, a `FAILED` or
 * `CANCELLED` one with its definition. Each `Config` holds the `Jar`, the
 * `Args` (`[]` when none was sent), the `MainClass` (absent when none was
 * sent) and the `Properties` as a map (`{}` when none was sent, in an order of
 * EMR's own); an omitted `ActionOnFailure` reads `TERMINATE_CLUSTER`.
 * `ListBootstrapActions` lists each action's `Name`, `ScriptPath` and `Args`
 * (`[]` when none was sent).
 *
 * Steps and bootstrap actions are create-only: a later step is no drift, so
 * only the steps the template declares are compared, matched by `Name`
 * (`matchByName`); a declared one the read lacks stays reported.
 */
import {
  InvalidRequestException,
  ListBootstrapActionsCommand,
  ListStepsCommand,
  type Command,
  type StepSummary,
} from '@aws-sdk/client-emr';
import type { EMRClusterProvider } from '../emr-cluster-provider.js';
import { filledDefaultsFrom } from '../../drift-declared-projection.js';
import { isPermissionDenial } from '../../identity-read-denied.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { inRecordedOrder } from './readback.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The create-only lists drift reads and compares when the template declares them. */
export const EMR_DECLARED_LIST_KEYS: readonly string[] = ['Steps', 'BootstrapActions'];

/**
 * The members EMR fills where a declared step or bootstrap action omits them
 * (measured): `ActionOnFailure: TERMINATE_CLUSTER`, and an empty `Args` /
 * `StepProperties`. Dropped from both sides only where the template omits
 * them, so a declared value stays compared.
 */
export const EMR_LIST_FILLED_DEFAULTS = filledDefaultsFrom({
  ActionOnFailure: ['TERMINATE_CLUSTER', 'TERMINATE_JOB_FLOW'],
  Args: [[]],
  StepProperties: [[]],
});

/** `TERMINATE_JOB_FLOW` is the legacy name of `TERMINATE_CLUSTER`: EMR and the CFn schema accept both. */
const TERMINATE_ALIASES: ReadonlySet<unknown> = new Set([
  'TERMINATE_CLUSTER',
  'TERMINATE_JOB_FLOW',
]);

/**
 * The read `ActionOnFailure` in `declared`'s spelling when the two name one
 * action (`TERMINATE_JOB_FLOW` / `TERMINATE_CLUSTER`), so a declared legacy
 * name EMR answers under the current one compares equal on every baseline.
 */
function actionOnFailureOf(read: string, declared: unknown): string {
  return TERMINATE_ALIASES.has(read) && TERMINATE_ALIASES.has(declared)
    ? (declared as string)
    : read;
}

/** Whether `properties` declares `key` as a non-empty list's worth of entries (`[]` declares none). */
export function declaresList(properties: Bag | undefined, key: string): boolean {
  const value = properties?.[key];
  return value != null && !(Array.isArray(value) && value.length === 0);
}

/** One `ListSteps` summary as the CFn `StepConfig`, its properties in `declared`'s order. */
export function stepConfigOf(step: StepSummary, declared: unknown): Bag {
  const config = step.Config ?? {};
  const jar: Bag = {};
  if (config.Jar !== undefined) jar['Jar'] = config.Jar;
  if (config.MainClass !== undefined) jar['MainClass'] = config.MainClass;
  jar['Args'] = [...(config.Args ?? [])];
  const declaredJar = isBag(declared) ? declared['HadoopJarStep'] : undefined;
  jar['StepProperties'] = inRecordedOrder(
    Object.entries(config.Properties ?? {}).map(([Key, Value]) => ({ Key, Value })),
    isBag(declaredJar) ? declaredJar['StepProperties'] : undefined,
    ['Key']
  );
  const out: Bag = {};
  if (step.Name !== undefined) out['Name'] = step.Name;
  if (step.ActionOnFailure !== undefined) {
    out['ActionOnFailure'] = actionOnFailureOf(
      step.ActionOnFailure,
      isBag(declared) ? declared['ActionOnFailure'] : undefined
    );
  }
  out['HadoopJarStep'] = jar;
  return out;
}

/** One `ListBootstrapActions` command as the CFn `BootstrapActionConfig`. */
export function bootstrapActionConfigOf(command: Command): Bag {
  const script: Bag = {};
  if (command.ScriptPath !== undefined) script['Path'] = command.ScriptPath;
  script['Args'] = [...(command.Args ?? [])];
  const out: Bag = {};
  if (command.Name !== undefined) out['Name'] = command.Name;
  out['ScriptBootstrapAction'] = script;
  return out;
}

/**
 * The `read` entries the `declared` list names, in its order: each declared
 * entry takes the OLDEST unmatched read entry of its `Name` (`read` is oldest
 * first), so a later step re-submitted under a declared name does not stand
 * in for the declared one. A declared entry no read entry matches is left
 * out, so the comparison reports it; a read entry no declared one names is
 * dropped.
 */
export function matchByName<T extends { Name?: string | undefined }>(
  read: readonly T[],
  declared: unknown
): Array<{ read: T; declared: Bag }> {
  if (!Array.isArray(declared)) return [];
  const left = [...read];
  const out: Array<{ read: T; declared: Bag }> = [];
  for (const entry of declared as unknown[]) {
    if (!isBag(entry) || typeof entry['Name'] !== 'string') continue;
    const i = left.findIndex((r) => r.Name === entry['Name']);
    if (i >= 0) out.push({ read: left.splice(i, 1)[0]!, declared: entry });
  }
  return out;
}

/**
 * The declared `Steps` and `BootstrapActions` as EMR holds them, each read
 * only when `properties` declares it (no call otherwise). A read that fails
 * for any reason but a gone cluster (a denied `elasticmapreduce:ListSteps`, a
 * throttle) leaves only that key out, with a warning naming the error class:
 * `canonicalizeDriftPair` then leaves it uncompared on that read. An
 * `InvalidRequestException` (the cluster left) is rethrown.
 *
 * `Steps` is also left out, with a warning, when the listing no longer holds
 * the steps the cluster was created with ({@link stepHistoryCut}): a declared
 * step is then missing because EMR dropped its record, not because it
 * changed, and a later step of its name would stand in for it.
 */
export async function readDeclaredLists(
  this: EMRClusterProvider,
  clusterId: string,
  properties: Bag | undefined,
  clusterReadyAt?: Date
): Promise<Bag> {
  const declaredSteps = properties?.['Steps'];
  const declaredActions = properties?.['BootstrapActions'];
  const readOne = (key: string, action: string, read: () => Promise<Bag[] | undefined>) =>
    read().then(
      (value) => ({ value }),
      (err: unknown) => {
        if (err instanceof InvalidRequestException) throw err;
        const name = (err as { name?: unknown } | null)?.name;
        const errorClass =
          typeof name === 'string' && /^[A-Za-z0-9]{1,64}$/.test(name) ? name : 'an error';
        const hint = isPermissionDenial(err) ? `; allow elasticmapreduce:${action}` : '';
        this.logger.warn(
          safeMsg`EMR cluster ${clusterId}: ${key} not read (${errorClass}${hint}).`
        );
        return undefined;
      }
    );
  const [steps, actions] = await Promise.all([
    declaresList(properties, 'Steps')
      ? readOne('Steps', 'ListSteps', async () => {
          const summaries = await listAll<StepSummary>(async (marker) => {
            const resp = await this.getClient().send(
              new ListStepsCommand({ ClusterId: clusterId, ...(marker && { Marker: marker }) })
            );
            return { items: resp.Steps, marker: resp.Marker };
          });
          if (
            stepHistoryCut(
              summaries,
              Array.isArray(declaredSteps) ? declaredSteps.length : 0,
              clusterReadyAt
            )
          ) {
            this.logger.warn(
              safeMsg`EMR cluster ${clusterId}: Steps not compared — ListSteps lists fewer steps from the cluster's creation than the template declares (they aged out of EMR's step history, or the cluster was not created with these steps).`
            );
            return undefined;
          }
          // Newest first on the wire: oldest first, so a declared step matches
          // the one RunJobFlow submitted.
          return matchByName(summaries.reverse(), declaredSteps).map((m) =>
            stepConfigOf(m.read, m.declared)
          );
        })
      : Promise.resolve(undefined),
    declaresList(properties, 'BootstrapActions')
      ? readOne('BootstrapActions', 'ListBootstrapActions', async () => {
          const commands = await listAll<Command>(async (marker) => {
            const resp = await this.getClient().send(
              new ListBootstrapActionsCommand({
                ClusterId: clusterId,
                ...(marker && { Marker: marker }),
              })
            );
            return { items: resp.BootstrapActions, marker: resp.Marker };
          });
          // Listed in the order sent (measured).
          return matchByName(commands, declaredActions).map((m) => bootstrapActionConfigOf(m.read));
        })
      : Promise.resolve(undefined),
  ]);
  const out: Bag = {};
  if (steps?.value !== undefined) out['Steps'] = steps.value;
  if (actions?.value !== undefined) out['BootstrapActions'] = actions.value;
  return out;
}

/**
 * Whether `steps` has lost some of the `declaredCount` steps `RunJobFlow`
 * submitted: none is listed, or fewer than `declaredCount` were created by
 * the time the cluster became ready. `RunJobFlow`'s steps are created with
 * the cluster, minutes before it is ready (measured: 0.2 s after its
 * creation, ready 4 min later), and EMR keeps a capped step history, dropping
 * the oldest records first. A step with no creation time, or a cluster not
 * ready yet, proves no cut. A cluster created with other steps (one adopted
 * by `cdkd import`) lists as many, so its difference stays reported.
 */
export function stepHistoryCut(
  steps: readonly StepSummary[],
  declaredCount: number,
  clusterReadyAt?: Date
): boolean {
  if (steps.length === 0) return true;
  if (!(clusterReadyAt instanceof Date)) return false;
  let atCreation = 0;
  for (const step of steps) {
    const created = step.Status?.Timeline?.CreationDateTime;
    if (!(created instanceof Date)) return false;
    if (created.getTime() <= clusterReadyAt.getTime()) atCreation += 1;
  }
  return atCreation < declaredCount;
}

async function listAll<T>(
  page: (
    marker: string | undefined
  ) => Promise<{ items: T[] | undefined; marker: string | undefined }>
): Promise<T[]> {
  const all: T[] = [];
  let marker: string | undefined;
  do {
    const resp = await page(marker);
    all.push(...(resp.items ?? []));
    marker = resp.marker;
  } while (marker);
  return all;
}
