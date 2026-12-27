import {
  healUnsentReferences,
  type UnsentReferenceHealInput,
} from '../../../deployment/unsent-reference-heal.js';
import {
  healRespelledReads,
  type RespelledReadsInput,
} from '../../../deployment/respelled-reads.js';
import {
  healSlashedSsmParameterNames,
  slashedSsmNameHealNote,
  slashedSsmNameHealPendingNote,
  slashedSsmNameHealAdoptedNote,
} from '../../../deployment/ssm-slashed-name-heal.js';
import {
  healZonelessDbInstanceRecords,
  type LiveDbInstanceZoneReader,
} from '../../../deployment/zoneless-db-instance-heal.js';
import { standsForInheritedSecret } from '../../../deployment/secret-redaction/nested-stack/reread.js';
import type { RecordedSecretValues } from '../../../deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceState, StackState } from '../../../types/state.js';
import { logger } from './logger.js';
import type { ComputeStackDiffOptions } from './types.js';

export function previewSsmNameHeal(
  state: StackState,
  template: CloudFormationTemplate,
  stackName: string,
  mode: 'apply' | 'pending'
): StackState {
  const healed = healSlashedSsmParameterNames(state, template, stackName);
  if (healed.heals.length === 0) return state;
  for (const heal of healed.heals) {
    if (mode === 'apply') logger.info(slashedSsmNameHealNote(heal));
    else logger.info(slashedSsmNameHealPendingNote(heal, stackName));
  }
  return mode === 'apply' ? { ...state, resources: healed.resources } : state;
}

export function noteAdoptedSsmNameHeals(
  state: StackState,
  adoptedRecords: Record<string, ResourceState> | undefined,
  template: CloudFormationTemplate,
  stackName: string
): void {
  if (Object.keys(adoptedRecords ?? {}).length === 0) return;
  const adopted = { ...state, resources: adoptedRecords ?? {} };
  for (const heal of healSlashedSsmParameterNames(adopted, template, stackName).heals) {
    logger.info(slashedSsmNameHealAdoptedNote(heal));
  }
}

/** Heal a copy: the loaded state stays as read, and nothing is saved. */
export async function previewZonelessDbInstanceHeal(
  state: StackState,
  template: CloudFormationTemplate,
  resolve: (value: unknown) => Promise<unknown>,
  readLiveZone: LiveDbInstanceZoneReader | undefined
): Promise<StackState> {
  const resources = { ...state.resources };
  const healed = await healZonelessDbInstanceRecords({
    resources,
    template,
    resolve,
    readLiveZone,
    log: (line, level) => logger[level](line),
  });
  return healed.length === 0 ? state : { ...state, resources };
}

export async function previewUnsentReferenceHeal(
  state: StackState,
  input: Omit<UnsentReferenceHealInput, 'resources' | 'warn'> &
    Pick<RespelledReadsInput, 'outputSources'>
): Promise<StackState> {
  const resources = { ...state.resources };
  const warn = (line: string): void => logger.warn(line);
  await healUnsentReferences({ ...input, resources, warn });
  await healRespelledReads({ ...input, resources, warn });
  return { ...state, resources };
}

/**
 * What the parent hands a nested stack, as the deploy's `inheritedSecrets` and `parameters` say:
 * its deploy resolves every reference among them. A top-level stack is handed nothing.
 */
export function handedDownInputs(
  options: Pick<ComputeStackDiffOptions, 'handedDownTokens' | 'parameters'>,
  standIns: ReadonlySet<string> | undefined,
  inherited: RecordedSecretValues | undefined
): Pick<UnsentReferenceHealInput, 'isInheritedSecret' | 'handedDownParameters'> {
  const tokens = options.handedDownTokens;
  return {
    isInheritedSecret: (token) =>
      tokens?.has(token) === true ||
      standIns?.has(token) === true ||
      standsForInheritedSecret(inherited, token),
    handedDownParameters: new Set(
      [tokens, standIns, inherited].some((set) => set !== undefined)
        ? Object.keys(options.parameters ?? {})
        : []
    ),
  };
}
