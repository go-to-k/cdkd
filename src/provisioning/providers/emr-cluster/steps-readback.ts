import { noteUnreadKeys } from '../../unread-keys.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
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

export const EMR_DECLARED_LIST_KEYS: readonly string[] = ['Steps', 'BootstrapActions'];

export const EMR_LIST_FILLED_DEFAULTS = filledDefaultsFrom({
  ActionOnFailure: ['TERMINATE_CLUSTER', 'TERMINATE_JOB_FLOW'],
  Args: [[]],
  StepProperties: [[]],
});

const TERMINATE_ALIASES: ReadonlySet<unknown> = new Set([
  'TERMINATE_CLUSTER',
  'TERMINATE_JOB_FLOW',
]);

function actionOnFailureOf(read: string, declared: unknown): string {
  return TERMINATE_ALIASES.has(read) && TERMINATE_ALIASES.has(declared)
    ? (declared as string)
    : read;
}

export function declaresList(properties: Bag | undefined, key: string): boolean {
  const value = properties?.[key];
  return value != null && !(Array.isArray(value) && value.length === 0);
}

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
 * `read` is oldest first: match the oldest, so a later step re-submitted under the same name
 * cannot stand in.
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

export async function readDeclaredLists(
  this: EMRClusterProvider,
  clusterId: string,
  properties: Bag | undefined,
  clusterReadyAt?: Date,
  context?: ReadCurrentStateContext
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
        noteUnreadKeys(context, [key]);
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
          // ListSteps returns newest first; reverse to match the step RunJobFlow submitted.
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
          return matchByName(commands, declaredActions).map((m) => bootstrapActionConfigOf(m.read));
        })
      : Promise.resolve(undefined),
  ]);
  const out: Bag = {};
  if (steps?.value !== undefined) out['Steps'] = steps.value;
  if (actions?.value !== undefined) out['BootstrapActions'] = actions.value;
  return out;
}

/** EMR caps step history and drops the oldest, so a missing declared step may not be a change. */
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
