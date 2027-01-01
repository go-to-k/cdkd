import { nestedChildStackName } from '../nested-child-journal.js';
import { digestAsText, outputDigestOf } from '../nested-output-digests.js';
import { outputTextChanged } from '../nested-output-spelling.js';
import { checkedOutputText } from '../intrinsic-resolver/cross-stack/attribute-read.js';
import type { DeployEngine } from '../deploy-engine.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import {
  carriesInheritedRedaction,
  hasMaskableValues,
  inheritNestedStackParameterAssociations,
  redactForState,
  unionOfSecretBags,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import type { MaskedInputSources } from '../masked-property-fingerprints.js';
import { passedSecretMacSources } from '../noecho-value-macs.js';
import { noteSecretNamedRecord } from './masking.js';
import { givenNumberTexts } from '../scalar-spelling.js';

/** Members that deploy() replaces or sets mid-run must stay live getters. */
export interface ResolverContextDeps {
  options: DeployEngine['options'];
  stateBackend: DeployEngine['stateBackend'];
  exportIndexStore: DeployEngine['exportIndexStore'];
  stackRegion: DeployEngine['stackRegion'];
  resolver: Pick<DeployEngine['resolver'], 'resolve'>;
  secretsRun: () => DeployEngine['secretsRun'];
  noEchoRun: () => DeployEngine['noEchoRun'];
  healBaseline: () => DeployEngine['healBaseline'];
  attributeHealer: () => DeployEngine['attributeHealer'];
  deferredReadiness?: () => DeployEngine['deferredReadiness'];
  recordedImports: () => DeployEngine['recordedImports'];
  recordedOutputReads: () => DeployEngine['recordedOutputReads'];
  runProducerRegionEvidence: () => DeployEngine['runProducerRegionEvidence'];
  runStackIdTail: () => DeployEngine['runStackIdTail'];
  runResolvedStackName: () => DeployEngine['runResolvedStackName'];
  signalReceiverStackId: () => DeployEngine['signalReceiverStackId'];
  asEarlier?: DeployEngine['asEarlier'];
}

export type BuildResolverContextFn = (
  base: Parameters<typeof buildResolverContext>[1],
  stackName: string
) => import('../intrinsic-function-resolver.js').ResolverContext;

/** Keep type-only: a value import breaks suites that vi.mock this module with a bare factory. */
type RedactedAttributeRead = import('../intrinsic-function-resolver.js').RedactedAttributeRead;

/** @internal */
export function buildResolverContext(
  deps: ResolverContextDeps,
  base: {
    template: CloudFormationTemplate;
    resources: Record<string, ResourceState>;
    parameters?: Record<string, unknown>;
    conditions?: Record<string, boolean>;
    /**
     * Pass only where it is read: its presence changes what the resolver serves (masked-leaf
     * skip).
     */
    redactedAttributeReads?: RedactedAttributeRead[];
    serveUnreadNoEcho?: true;
    servesHeldOutputs?: true;
  },
  stackName: string
): import('../intrinsic-function-resolver.js').ResolverContext {
  const recordedSecretValues = new Map<string, string>();
  if (deps.options.inheritedSecrets && carriesInheritedRedaction(deps.options.inheritedSecrets)) {
    inheritNestedStackParameterAssociations(recordedSecretValues, deps.options.inheritedSecrets);
  }
  const numberTexts =
    deps.options.numbersAsBound === true
      ? undefined
      : givenNumberTexts(base.template, base.parameters, deps.options.parameters, {
          names: new Set([
            ...(deps.noEchoRun().inheritedNoEchoParameters ?? []),
            ...(deps.options.passedNoEchoParameters ?? []),
          ]),
          secrets: deps.options.inheritedSecrets,
        });
  return {
    template: base.template,
    resources: base.resources,
    ...(base.parameters &&
      Object.keys(base.parameters).length > 0 && { parameters: base.parameters }),
    ...(base.conditions &&
      Object.keys(base.conditions).length > 0 && { conditions: base.conditions }),
    ...(numberTexts !== undefined && numberTexts.size > 0 && { givenNumberTexts: numberTexts }),
    stateBackend: deps.stateBackend,
    stackName,
    stackIdTail: () => deps.runStackIdTail()?.(),
    resolvedStackName: () => deps.runResolvedStackName()?.(),
    stackIdOverride: () => deps.signalReceiverStackId(),
    ...(deps.exportIndexStore && { exportIndex: deps.exportIndexStore }),
    recordedImports: deps.recordedImports(),
    recordedOutputReads: deps.recordedOutputReads(),
    attributeHealer: Object.assign(
      (logicalId: string, resource: ResourceState) =>
        deps.attributeHealer().heal(logicalId, resource, stackName),
      {
        readProperties: (logicalId: string, resource: ResourceState) =>
          deps.attributeHealer().readProperties(logicalId, resource, stackName),
        wroteRecord: (logicalId: string, resource: ResourceState) =>
          !deps.attributeHealer().isLoaded(logicalId, resource),
      }
    ),
    ...(deps.deferredReadiness && {
      deferredReadiness: {
        awaitReady: (logicalId: string, reason: string) =>
          deps.deferredReadiness!().awaitReady(logicalId, reason),
        readAfterReady: (logicalId: string, resource: ResourceState) =>
          deps.attributeHealer().readAfterReadiness(logicalId, resource, stackName),
      },
    }),
    // Never pre-load these into recordedSecretValues: substring redaction would rewrite unrelated
    // literals.
    ...(deps.options.inheritedSecrets &&
      carriesInheritedRedaction(deps.options.inheritedSecrets) && {
        inheritedSecrets: deps.options.inheritedSecrets,
      }),
    ...(deps.options.inheritedPhysicalNameCopies && {
      inheritedPhysicalNameCopies: deps.options.inheritedPhysicalNameCopies,
    }),
    ...(deps.options.inheritedReferenceProvenance && {
      inheritedReferenceProvenance: deps.options.inheritedReferenceProvenance,
    }),
    ...(deps.options.passedParameterClasses && {
      passedParameterClasses: deps.options.passedParameterClasses,
    }),
    // Fresh per context, so each bag is redacted only with secrets from its own resolution.
    recordedSecretValues,
    noEchoAttributeResources: deps.noEchoRun().noEchoAttributeResources,
    subFloorNoEchoReads: deps.noEchoRun().subFloorNoEchoReads,
    secretNameNeedles: (logicalId: string) =>
      noteSecretNamedRecord(
        deps.secretsRun(),
        logicalId,
        Object.hasOwn(base.resources, logicalId) ? base.resources[logicalId] : undefined
      ),
    producerSecrets: (logicalId: string) => deps.secretsRun().perResourceSecrets.get(logicalId),
    secretRegionEvidence: () => deps.runProducerRegionEvidence()?.(),
    producerPreRunPhysicalId: (logicalId: string) =>
      Object.hasOwn(deps.healBaseline(), logicalId)
        ? deps.healBaseline()[logicalId]?.physicalId
        : undefined,
    ...(deps.noEchoRun().heldReferences.own.size > 0 && {
      heldNoEcho: deps.noEchoRun().heldReferences,
    }),
    ...(deps.asEarlier && {
      keepHeldText: 'as-sent' as const,
      printingSecrets: deps.asEarlier.printing(),
    }),
    ...(base.serveUnreadNoEcho && { serveUnreadNoEcho: true as const }),
    ...(base.servesHeldOutputs && { servesHeldOutputs: true as const }),
    ...(base.redactedAttributeReads && {
      redactedAttributeReads: base.redactedAttributeReads,
    }),
  };
}

/**
 * Print-only bag: the row's bag is the child's inheritedSecrets, where log-only needles would
 * withhold exports.
 */
export function printNestedStackReadsOnly(
  context: import('../intrinsic-function-resolver.js').ResolverContext,
  resourceType: string,
  rowPrintingRegistry: RecordedSecretValues
): void {
  if (resourceType !== 'AWS::CloudFormation::Stack') return;
  for (const [value, shown] of context.printingSecrets ?? []) rowPrintingRegistry.set(value, shown);
  context.printingSecrets = rowPrintingRegistry;
}

function getAttTargetOf(node: unknown): string | undefined {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined;
  const record = node as Record<string, unknown>;
  const getAtt = record['Fn::GetAtt'];
  if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') return getAtt[0];
  if (typeof getAtt === 'string') return getAtt.split('.')[0];
  return undefined;
}

/** @internal */
export function maskedInputSources(
  deps: ResolverContextDeps,
  template: CloudFormationTemplate,
  resources: Record<string, ResourceState>,
  conditions: Record<string, boolean> | undefined,
  stackName: string
): MaskedInputSources | undefined {
  const parameters = deps.secretsRun().fingerprintParameters;
  if (parameters === undefined) return undefined;
  const noEchoRun = deps.noEchoRun();
  const passedSecret = noEchoRun.passedSecretParameters;
  const passedPublic = [...(deps.options.passedParameterTexts?.keys() ?? [])].filter(
    (name) => parameters.parameterInput(name).kind === 'value'
  );
  return {
    template,
    parameterInput: parameters.parameterInput,
    conditions,
    ...(deps.asEarlier && { asEarlier: true as const }),
    ...(passedPublic.length > 0 && { passedPublic: new Set(passedPublic) }),
    ...(passedSecret !== undefined &&
      passedSecret.size > 0 && {
        passedSecretMacs: passedSecretMacSources(
          passedSecret,
          conditions,
          async () =>
            noEchoRun.noEchoMacs === undefined ? undefined : noEchoRun.noEchoMacs.macs(),
          noEchoRun.passedTextMacs
        ),
      }),
    childTemplate: deps.secretsRun().fingerprintChildTemplates,
    nestedOutputText: (logicalId, attribute) => {
      const run = deps.secretsRun();
      const text = checkedOutputText(
        {
          template,
          resources,
          inheritedSecrets: deps.options.inheritedSecrets,
          parameters: deps.options.parameters,
          producerSecrets: (row) => run.perResourceSecrets.get(row),
        },
        logicalId,
        attribute
      );
      if (text === undefined) {
        const row = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
        const child = nestedChildStackName(stackName, logicalId);
        return digestAsText(
          outputDigestOf(row, child, deps.stackRegion, attribute),
          run.outputDigestsBefore.get(logicalId)?.[attribute]
        );
      }
      const before = run.outputsBefore.get(logicalId)?.[attribute];
      return { text, changed: outputTextChanged(before, text) };
    },
    resolve: async (node: unknown) => {
      // No healer, probe phase: a physical-id fallback guess must not be hashed, counted or
      // warned.
      const { attributeHealer: _healer, ...base } = buildResolverContext(
        deps,
        {
          template,
          resources,
          parameters: parameters.bound,
          ...(conditions && { conditions }),
        },
        stackName
      );
      const context = {
        ...base,
        recordedImports: [],
        recordedOutputReads: [],
        bestEffort: true,
        skipDynamicReferences: true,
        staleAttributeHeal: { phase: 'probe' as const },
        printingSecrets: unionOfSecretBags([deps.secretsRun().fingerprintNoEchoValues]),
      };
      const value = await deps.resolver.resolve(structuredClone(node), context);
      const secrets: RecordedSecretValues | undefined = context.recordedSecretValues;
      // Keep as written exactly when the save's redaction would change it, so both diff sides
      // agree.
      const target = getAttTargetOf(node);
      const targetSecrets =
        target === undefined ? undefined : deps.secretsRun().perResourceSecrets.get(target);
      if (targetSecrets !== undefined && hasMaskableValues(targetSecrets)) {
        const probe = { value };
        const redacted = redactForState(probe, {
          provenance: 'value-scan',
          secrets: targetSecrets,
        });
        if (JSON.stringify(redacted) !== JSON.stringify(probe)) {
          return { value, keepAsWritten: true };
        }
      }
      return { value, ...(secrets && { secrets }) };
    },
  };
}
