import type { DeployEngine } from '../deploy-engine.js';
import type { BuildResolverContextFn } from './resolver-context.js';
import type { Logger } from '../../types/config.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ReferenceProvenance, ResourceState, StackState } from '../../types/state.js';
import { isThrottlingError } from '../retryable-errors.js';
import { safeMsg } from '../../utils/display-safe.js';
import { MIN_NEEDLE_LENGTH } from '../secret-redaction.js';
import { type RecordedSecretValues, resolvedPlaintextOf } from '../secret-redaction/pairs.js';
import { passProvenanceFor } from '../secret-redaction/reference-provenance.js';
import {
  hasReferenceProvenanceField,
  recordReferenceTokens,
  validateReferenceProvenance,
} from '../reference-provenance-record.js';

export interface ProvenanceCaptureOutcome {
  record: ResourceState;
  field: Record<string, ReferenceProvenance> | undefined;
}

export interface ProvenanceCaptureDeps {
  buildResolverContext: BuildResolverContextFn;
  resolver: Pick<IntrinsicFunctionResolver, 'resolve'>;
  logger: Pick<Logger, 'warn'>;
}

export class ProvenanceCapture {
  private readonly tasks = new Map<string, Promise<ProvenanceCaptureOutcome>>();

  private readonly deps: ProvenanceCaptureDeps;

  constructor(deps: ProvenanceCaptureDeps) {
    this.deps = deps;
  }

  kickOffProvenanceCapture(args: {
    noChange: readonly string[];
    resources: Readonly<Record<string, ResourceState>>;
    template: CloudFormationTemplate;
    parameters: Record<string, unknown> | undefined;
    conditions: Record<string, boolean> | undefined;
    stackName: string;
  }): void {
    const { noChange, resources, template } = args;
    let chain: Promise<unknown> = Promise.resolve();
    for (const logicalId of noChange) {
      const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
      if (record === undefined || hasReferenceProvenanceField(record)) continue;
      const tokens = recordReferenceTokens(record);
      if (tokens.size === 0) continue;
      const definition = Object.hasOwn(template.Resources, logicalId)
        ? template.Resources[logicalId]
        : undefined;
      const properties = definition?.Properties ?? {};
      const task = chain
        .then(() => this.captureOne(logicalId, record, tokens, properties, args))
        .catch((): ProvenanceCaptureOutcome => ({ record, field: undefined }));
      chain = task;
      this.tasks.set(logicalId, task);
    }
  }

  private warnUnattributed(logicalId: string): void {
    this.deps.logger.warn(
      safeMsg`Could not record where the secret reference(s) in ${logicalId} were resolved (state schema v12 migration). cdkd keeps its previous handling of them; update ${logicalId} to record it.`
    );
  }

  private async captureOne(
    logicalId: string,
    record: ResourceState,
    tokens: ReadonlySet<string>,
    properties: Record<string, unknown>,
    args: {
      resources: Readonly<Record<string, ResourceState>>;
      template: CloudFormationTemplate;
      parameters: Record<string, unknown> | undefined;
      conditions: Record<string, boolean> | undefined;
      stackName: string;
    }
  ): Promise<ProvenanceCaptureOutcome> {
    const bag: RecordedSecretValues = new Map();
    const { attributeHealer: _healer, ...base } = this.deps.buildResolverContext(
      {
        template: args.template,
        resources: { ...args.resources },
        ...(args.parameters && { parameters: args.parameters }),
        ...(args.conditions && { conditions: args.conditions }),
      },
      args.stackName
    );
    const { producerSecrets: _producer, ...withoutRecorders } = base;
    const context = {
      ...withoutRecorders,
      recordedSecretValues: bag,
      recordedImports: [],
      recordedOutputReads: [],
      staleAttributeHeal: { phase: 'probe' as const },
      printingSecrets: new Map<string, string>(),
      provenanceCapture: true as const,
    };
    const stored = record.properties ?? {};
    for (const [key, value] of Object.entries(properties)) {
      if (
        !Object.hasOwn(stored, key) ||
        recordReferenceTokens({ properties: stored[key] }).size === 0
      ) {
        continue;
      }
      try {
        await this.deps.resolver.resolve(structuredClone(value), context);
      } catch (error) {
        if (isThrottlingError(error)) return { record, field: undefined };
      }
    }
    const physicalId = typeof record.physicalId === 'string' ? record.physicalId.toLowerCase() : '';
    const field: Record<string, ReferenceProvenance> = {};
    let unattributed = false;
    for (const token of [...tokens].sort()) {
      const pass = passProvenanceFor(bag, token);
      const plaintext = resolvedPlaintextOf(bag, token);
      const named =
        plaintext !== undefined &&
        plaintext.length >= MIN_NEEDLE_LENGTH &&
        physicalId.includes(plaintext.toLowerCase());
      const entry =
        validateReferenceProvenance(token, {
          ...(pass?.region !== undefined && { region: pass.region }),
          ...(pass?.throughParameter === true && { throughParameter: true }),
          ...(named && pass?.versions !== undefined && { versions: pass.versions }),
        }) ?? {};
      if (entry.region === undefined && entry.versions === undefined) unattributed = true;
      field[token] = entry;
    }
    if (unattributed) this.warnUnattributed(logicalId);
    return { record, field };
  }

  async drainProvenanceCaptures(stateResources: Record<string, ResourceState>): Promise<number> {
    if (this.tasks.size === 0) return 0;
    const entries = [...this.tasks.entries()];
    this.tasks.clear();
    const outcomes = await Promise.all(entries.map(([, task]) => task));
    let installed = 0;
    for (let i = 0; i < entries.length; i++) {
      const logicalId = entries[i]![0];
      const { record, field } = outcomes[i]!;
      if (field === undefined) continue;
      const target = Object.hasOwn(stateResources, logicalId)
        ? stateResources[logicalId]
        : undefined;
      if (
        target === undefined ||
        target.physicalId !== record.physicalId ||
        target.resourceType !== record.resourceType
      ) {
        continue;
      }
      stateResources[logicalId] = { ...target, referenceProvenance: field };
      installed++;
    }
    return installed;
  }
}

export function provenanceBaselineOf(
  state: Pick<StackState, 'outputs' | 'outputReferenceProvenance' | 'outputMaskedSources'>,
  tokenFree: boolean
): NonNullable<DeployEngine['provenanceBaseline']> {
  return {
    outputs: state.outputs,
    ...(state.outputReferenceProvenance !== undefined && {
      outputReferenceProvenance: state.outputReferenceProvenance,
    }),
    ...(state.outputMaskedSources !== undefined && {
      outputMaskedSources: state.outputMaskedSources,
    }),
    tokenFree,
  };
}
