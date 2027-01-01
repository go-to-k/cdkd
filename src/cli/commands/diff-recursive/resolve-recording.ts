import type { IntrinsicFunctionResolver } from '../../../deployment/intrinsic-function-resolver.js';
import type {
  CrossStackRead,
  ResolverContext,
} from '../../../deployment/intrinsic-resolver/context.js';
import type { RedactedAttributeRead } from '../../../deployment/intrinsic-resolver/context/refusals.js';
import type { RecordedSecretValues } from '../../../deployment/secret-redaction.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { ResourceState } from '../../../types/state.js';
import { withoutInputs } from './moved-permissions.js';
import type { MovedInputs } from '../../../analyzer/cross-stack-preview.js';

/** A diff's resolution of template values, recording what it reads into `bag`. */
export const resolvingInto =
  ({
    resolver,
    base,
    secretNameNeedles,
    resources,
    stateBackend,
    mergedParameters,
    movedInputs,
    givenTexts,
    noteFailure,
  }: {
    resolver: IntrinsicFunctionResolver;
    /** What every resolution's context carries. */
    base: Omit<
      ResolverContext,
      'recordedSecretValues' | 'resources' | 'stateBackend' | 'secretNameNeedles'
    >;
    secretNameNeedles: () => NonNullable<ResolverContext['secretNameNeedles']>;
    resources: () => Record<string, ResourceState>;
    stateBackend: S3StateBackend;
    mergedParameters: Record<string, unknown> | undefined;
    movedInputs: MovedInputs | undefined;
    givenTexts: ReadonlyMap<string, string | readonly string[]> | undefined;
    noteFailure: (value: unknown, context: ResolverContext) => Promise<void>;
  }) =>
  (
    bag: RecordedSecretValues,
    printingSecrets?: RecordedSecretValues,
    crossStackReads?: Map<string, CrossStackRead>,
    redactedAttributeReads?: RedactedAttributeRead[],
    backend: S3StateBackend = stateBackend,
    records?: Readonly<Record<string, ResourceState>>,
    inputs?: Readonly<Record<string, unknown>>,
    {
      numbersAsBound,
      onMaskServed,
      publishes,
    }: {
      numbersAsBound?: true;
      onMaskServed?: () => string | undefined;
      publishes?: true;
    } = {}
  ) =>
  async (value: unknown): Promise<unknown> => {
    const context: ResolverContext = {
      ...base,
      recordedSecretValues: bag,
      ...(redactedAttributeReads && { redactedAttributeReads }),
      ...(printingSecrets && { printingSecrets }),
      ...(onMaskServed && { onMaskServed }),
      ...(publishes && { publishes }),
      ...(crossStackReads && { crossStackReads }),
      secretNameNeedles: secretNameNeedles(),
      resources: records ?? resources(),
      stateBackend: backend,
      ...(movedInputs && { movedInputs: withoutInputs(movedInputs, inputs) }),
      // Pass parameters and defaults as the deploy does, or `Ref`s to them diff as spurious
      // UPDATEs.
      ...(mergedParameters && { parameters: { ...mergedParameters, ...inputs } }),
      ...(numbersAsBound !== true &&
        givenTexts !== undefined &&
        givenTexts.size > 0 && { givenNumberTexts: givenTexts }),
    };
    try {
      return await resolver.resolve(value, context);
    } catch (error) {
      const {
        movedInputs: _moved,
        crossStackPreview: _preview,
        crossStackReads: _reads,
        redactedAttributeReads: _redacted,
        attributeHealer: _healer,
        ...recorded
      } = context;
      await noteFailure(value, recorded as ResolverContext);
      throw error;
    }
  };

/** The same resolution of an output, telling its caller when a cross-stack read answers the mask. */
export const notingMasks =
  (into: ReturnType<typeof resolvingInto>, printingSecrets: RecordedSecretValues) =>
  (bag: RecordedSecretValues, onMaskServed?: () => string | undefined) => {
    const rest = [undefined, undefined, undefined, undefined, undefined] as const;
    return into(bag, printingSecrets, ...rest, {
      publishes: true,
      ...(onMaskServed && { onMaskServed }),
    });
  };
