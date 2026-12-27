import { sameAroundPadding } from '../padded-comparison.js';
/**
 * The run an earlier cdkd would have made: it left the references a parameter or a mapping holds
 * as text, compared that with the record, and handed it to nested stacks.
 */
import { isDeepStrictEqual } from 'node:util';
import { liveHoldsFreshLeaves } from '../deploy-value-equality.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../types/state.js';
import type { DeployEngine } from '../deploy-engine.js';
import { withLogMuted } from '../../utils/log-mute.js';
import { collecting, type SavedValue } from '../earlier-comparison.js';
import { classifyPassedParameters } from '../masked-property-fingerprints.js';
import { numberParameterText } from '../scalar-coerce.js';
import { numberParameterTextOf } from '../../provisioning/schema-scalar-coerce.js';
import {
  carriesInheritedRedaction,
  maskAtCoordinates,
  noEchoCoordinatesOf,
  redactForState,
  passedNoEchoParametersOf,
  recordNestedStackParameterExpressions,
  recordPassedNoEchoParameters,
  unionOfSecretBags,
  valueAtCoordinate,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../secret-redaction/nested-stack/parameter-tables.js';
import { snapshotPassProvenance } from '../secret-redaction/reference-provenance.js';
import {
  parametersForConditions,
  settleParameters,
  setUpRunValueMacs,
} from './deploy-flow/parameters.js';
import { redactParametersForDiff, SecretsRunState } from './masking.js';
import { NoEchoRunState, noEchoPositionSources, seedPersistedNoEchoAttributes } from './noecho.js';
import type { DeployEngineOptions } from './options.js';
import { buildResolverContext, maskedInputSources } from './resolver-context.js';
import { paddedBindingsOf, untrimmedValues } from '../untrimmed-bindings.js';
import { boundParameterText } from '../../utils/parameter-types.js';
import { defineOwnKey } from '../../utils/own-keys.js';
import {
  recordUntrimmedSecretSpellings,
  type UntrimmedRun,
  untrimmedValueOf,
} from './untrimmed-run.js';
import { nestedRowParametersByName } from '../secret-redaction/nested-row-parameters.js';

/** What an earlier parent handed down. It holds secret values: never log or write it. */
export type EarlierOptions = Pick<
  DeployEngineOptions,
  | 'parameters'
  | 'inheritedSecrets'
  | 'inheritedReferenceProvenance'
  | 'passedParameterClasses'
  | 'passedNoEchoParameters'
>;

export interface EarlierRun {
  engine: DeployEngine;
  parameterValues: Record<string, unknown>;
  conditions: Record<string, boolean>;
  template: CloudFormationTemplate;
  /** The records as they were loaded. */
  loaded?: Readonly<Record<string, ResourceState>>;
  /** Its plan over them. Set where this version plans a replacement. */
  changes?: ReadonlyMap<string, ResourceChange>;
  settle?: (
    resources: Record<string, ResourceState>,
    logicalId: string,
    key: string,
    value: unknown
  ) => Promise<void>;
  /** The same binding trimmed: what an earlier comparison of a record this version wrote gives. */
  trimmed?: { engine: DeployEngine; parameterValues: Record<string, unknown> };
  /** Reports masked create-only properties, once: their records show no text. */
  warnOfHiddenText?: (resources: Record<string, ResourceState>, logicalId: string) => Promise<void>;
}

const silent = new Proxy(
  {},
  { get: (_, name) => (name === 'child' ? () => silent : () => undefined) }
) as DeployEngine['logger'];

const holdsText = (value: unknown): boolean =>
  JSON.stringify(value)?.includes('{{resolve:') === true;

/** `undefined` where an earlier cdkd bound the same values: it then compared as this one does. */
export const earlierRunOf: typeof bindEarlierRun = (...args) =>
  withLogMuted(() => bindEarlierRun(...args));

async function bindEarlierRun(
  engine: DeployEngine,
  {
    stackName,
    template,
    currentState,
    parameterValues,
    conditions,
  }: {
    stackName: string;
    template: CloudFormationTemplate;
    currentState: StackState;
    parameterValues: Record<string, unknown>;
    conditions: Record<string, boolean>;
  }
): Promise<EarlierRun | undefined> {
  const passed = engine.options.earlier;
  const texts = parametersForConditions(engine, parameterValues);
  if (passed === undefined && !holdsText([texts, template.Mappings])) return undefined;
  // An earlier cdkd bound each text untrimmed.
  const padding = paddedBindingsOf(parameterValues);
  const values = untrimmedValues(texts, padding);
  const options: DeployEngineOptions = {
    ...engine.options,
    ...(passed && {
      inheritedSecrets: undefined,
      passedParameterClasses: undefined,
      ...passed,
    }),
    earlier: undefined,
    untrimmed: undefined,
    passedHeldTexts: undefined,
    passedParameterTexts: undefined,
  } as DeployEngineOptions;
  const other = Object.keys(passed?.parameters ?? {}).filter(
    (name) =>
      Object.hasOwn(template.Parameters ?? {}, name) &&
      passed!.parameters![name] !== engine.options.parameters?.[name]
  );
  if (other.length > 0) {
    // The others are bound: binding them again could read Parameter Store again.
    const bound = await engine.resolver.resolveParameters(
      {
        ...template,
        Parameters: Object.fromEntries(other.map((name) => [name, template.Parameters![name]!])),
      },
      Object.fromEntries(other.map((name) => [name, passed!.parameters![name]!])),
      {
        ...(options.inheritedSecrets && { inheritedSecrets: options.inheritedSecrets }),
        asGiven: true,
      }
    );
    for (const name of other) values[name] = bound[name];
  }
  recordUntrimmedSecretSpellings(engine, template, values);
  const runOf = (bound: Record<string, unknown>): DeployEngine => {
    const run = Object.create(engine) as DeployEngine;
    Object.assign(run, {
      options,
      logger: silent,
      // Its own counters: a fallback it meets is not one the deploy reports.
      resolver: Object.create(engine.resolver) as DeployEngine['resolver'],
      diffCalculator: collecting(engine.diffCalculator, []),
      // It hides the texts it was given, and this run's lines can also hold what they stand for.
      asEarlier: {
        printing: () =>
          unionOfSecretBags([
            engine.options.inheritedSecrets,
            engine.secretsRun.fingerprintNoEchoValues,
            engine.secretsRun.conditionsPassSecrets,
          ]),
      },
      earlier: undefined,
      untrimmed: undefined,
      secretsRun: new SecretsRunState(),
      noEchoRun: new NoEchoRunState(),
      recordedImports: [...engine.recordedImports],
      recordedOutputReads: [...engine.recordedOutputReads],
    });
    settleParameters(run, template, bound);
    setUpRunValueMacs(run, { template, parameterValues: bound, stackName, currentState });
    return run;
  };
  const run = runOf(values);
  // The same binding trimmed: a record this version wrote holds what it gives.
  const trimmedValues = trimmedLike(values, texts, padding, other);
  const trimmed = trimmedValues === undefined ? undefined : runOf(trimmedValues);
  const verdicts =
    other.length === 0
      ? conditions
      : await engine.resolver.evaluateConditions({
          ...buildResolverContext(
            run.resolverContextDeps(),
            { template, resources: currentState.resources, parameters: values },
            stackName
          ),
          suppliedParameterTexts: { ...engine.options.parameters, ...passed?.parameters },
        });
  const effective = engine.templateParser.filterResourcesByCondition(template, verdicts);
  for (const each of [run, trimmed]) {
    if (each === undefined) continue;
    each.noEchoRun.constructPathTemplate = effective;
    each.noEchoRun.noEchoConditions = verdicts;
    seedPersistedNoEchoAttributes(each.noEchoRun, currentState.resources);
  }
  return {
    engine: run,
    parameterValues: values,
    conditions: verdicts,
    template: effective,
    ...(trimmed &&
      trimmedValues && { trimmed: { engine: trimmed, parameterValues: trimmedValues } }),
  };
}

/** `values` with each text an untrimmed binding padded trimmed again, or undefined where none is. */
function trimmedLike(
  values: Record<string, unknown>,
  texts: Record<string, unknown>,
  padding: ReadonlyMap<string, unknown> | undefined,
  other: readonly string[]
): Record<string, unknown> | undefined {
  let out: Record<string, unknown> | undefined;
  const put = (name: string, value: unknown): void => {
    if (Object.is(values[name], value)) return;
    out ??= Object.assign(Object.create(null) as Record<string, unknown>, values);
    defineOwnKey(out, name, value);
  };
  for (const name of padding?.keys() ?? []) if (Object.hasOwn(texts, name)) put(name, texts[name]);
  for (const name of other) {
    const value = values[name];
    if (typeof value === 'string') put(name, boundParameterText(value));
  }
  return out;
}

/**
 * What an earlier cdkd sent for `node`, under the untrimmed binding and then the trimmed one where
 * they differ: a record this version wrote holds what the trimmed one gives. They can hold a
 * secret's value.
 */
export async function earlierSentAroundPadding(
  earlier: EarlierRun,
  resources: Record<string, ResourceState>,
  stackName: string,
  node: unknown
): Promise<unknown[]> {
  const sent = [await earlierSentOf(earlier, resources, stackName, node)];
  const { trimmed } = earlier;
  if (trimmed !== undefined) {
    sent.push(
      await earlierSentOf(
        { ...earlier, engine: trimmed.engine, parameterValues: trimmed.parameterValues },
        resources,
        stackName,
        node
      )
    );
  }
  return sent;
}

/**
 * Whether AWS holds, at a key's leaves, what an earlier cdkd sent for the key: the text of a
 * reference (`earlier`, under either binding) or a value it bound untrimmed (`untrimmed`).
 */
export function liveHoldsSentTextOf(
  earlier: EarlierRun | undefined,
  {
    resources,
    stackName,
    desiredProps,
    resolved,
    untrimmed,
  }: {
    resources: Record<string, ResourceState>;
    stackName: string;
    desiredProps: Record<string, unknown>;
    resolved: Parameters<typeof liveHoldsFreshLeaves>[1];
    untrimmed?: UntrimmedRun | undefined;
  }
): (
  live: Record<string, unknown>,
  key: string,
  leaves: Parameters<typeof liveHoldsFreshLeaves>[3]
) => Promise<boolean> {
  const sentFor = new Map<string, Promise<unknown[] | undefined>>();
  return async (live, key, leaves) => {
    if (earlier === undefined && untrimmed === undefined) return false;
    if (!sentFor.has(key)) {
      const node = desiredProps[key];
      sentFor.set(
        key,
        Promise.all([
          earlier === undefined
            ? []
            : earlierSentAroundPadding(earlier, resources, stackName, node),
          untrimmed === undefined ? [] : [untrimmedValueOf(untrimmed, resources, stackName, node)],
        ])
          .then(async ([sent, bound]) => [
            ...sent,
            // Only where it differs from today's value by whitespace: else a real change.
            ...(await Promise.all(bound)).filter((value) =>
              sameAroundPadding(value, resolved.resolvedProps[key])
            ),
          ])
          .catch(() => undefined)
      );
    }
    const sent = await sentFor.get(key);
    return (
      sent !== undefined &&
      sent.some((each) =>
        liveHoldsFreshLeaves(
          live,
          resolved,
          key,
          leaves.map((leaf) => ({ ...leaf, plaintext: valueAtCoordinate(each, leaf.path) }))
        )
      )
    );
  };
}

/** What an earlier cdkd sent for `node`. It can hold a secret's value. */
export function earlierSentOf(
  { engine: run, parameterValues, conditions, template }: EarlierRun,
  resources: Record<string, ResourceState>,
  stackName: string,
  node: unknown
): Promise<unknown> {
  const context = buildResolverContext(
    run.resolverContextDeps(),
    { template, resources, parameters: parameterValues, conditions },
    stackName
  );
  return withLogMuted(() => run.resolver.resolve(structuredClone(node), context));
}

/** What an earlier cdkd gave for `node` in its comparison: secret references stay text. */
export function earlierValueOf(
  { engine: run, parameterValues, conditions, template }: EarlierRun,
  resources: Record<string, ResourceState>,
  stackName: string,
  node: unknown
): Promise<unknown> {
  const context = buildResolverContext(
    run.resolverContextDeps(),
    {
      template,
      resources,
      parameters: redactParametersForDiff(run.maskingDeps(), parameterValues),
      conditions,
    },
    stackName
  );
  return withLogMuted(() =>
    run.resolver.resolve(structuredClone(node), {
      ...context,
      bestEffort: true,
      skipDynamicReferences: true,
    })
  );
}

/** What this version saves for a property, beside what it and an earlier cdkd send. */
export async function savedValueOf(
  engine: DeployEngine,
  {
    stackName,
    template,
    parameterValues,
    conditions,
    resources,
    key,
    node,
  }: Omit<EarlierRun, 'engine'> & {
    stackName: string;
    resources: Record<string, ResourceState>;
    key: string;
    node: unknown;
  }
): Promise<SavedValue> {
  const context = buildResolverContext(
    engine.resolverContextDeps(),
    { template, resources, parameters: parameterValues, conditions },
    stackName
  );
  // The object that is resolved: a save finds the references of a text by the node it came from.
  const source = { [key]: structuredClone(node) };
  const now = await withLogMuted(() => engine.resolver.resolve(source[key], context));
  const redacted = redactForState(
    { [key]: now },
    {
      provenance: 'template-derived',
      secrets: context.recordedSecretValues ?? new Map(),
      source,
      generation: 'same-generation',
    }
  );
  const sources = noEchoPositionSources(engine.noEchoRun, resources, template, conditions);
  return {
    value: (sources
      ? maskAtCoordinates(redacted, noEchoCoordinatesOf(source, { [key]: now }, sources))
      : redacted
    )[key],
    now,
    sent:
      engine.earlier === undefined
        ? now
        : await earlierSentAroundPadding(engine.earlier, resources, stackName, node).then(
            (sent) => sent.find((each) => isDeepStrictEqual(each, now)) ?? sent[0]
          ),
  };
}

const passedOn = new WeakMap<object, EarlierOptions>();

/** As the nested stack provider passes them: a Number parameter as the text it was given. */
export function passedParameterTexts(
  resolved: Readonly<Record<string, unknown>>,
  rowParameters: unknown,
  text: ReadonlyMap<string, string>,
  conditions: Readonly<Record<string, boolean>>
): Record<string, string> {
  const sent = nestedRowParametersByName(rowParameters, conditions) ?? {};
  return Object.fromEntries(
    Object.entries(resolved).map(([name, value]) => [
      name,
      (typeof value === 'number' && Object.hasOwn(sent, name)
        ? numberParameterTextOf(sent[name], text, conditions)
        : undefined) ?? String(value),
    ])
  );
}

export const earlierOptionsOf = (bag: object | undefined): EarlierOptions | undefined =>
  bag === undefined ? undefined : passedOn.get(bag);

/** Hands a nested stack, beside `bag`, what an earlier cdkd would have handed it. */
export const passEarlierValues: typeof resolveEarlierValues = (...args) =>
  withLogMuted(() => resolveEarlierValues(...args));

async function resolveEarlierValues(
  engine: DeployEngine,
  bag: object,
  properties: Record<string, unknown>,
  resources: Record<string, ResourceState>,
  stackName: string
): Promise<void> {
  passedOn.delete(bag);
  const earlier = engine.earlier;
  if (earlier === undefined) return;
  const { engine: run, parameterValues, conditions, template } = earlier;
  const context = buildResolverContext(
    run.resolverContextDeps(),
    { template, resources, parameters: parameterValues, conditions },
    stackName
  );
  const parameters = structuredClone(properties['Parameters']);
  let resolved: { Parameters?: Record<string, unknown> };
  try {
    resolved = (await engine.resolver.resolve(
      { Parameters: parameters },
      context
    )) as typeof resolved;
  } catch {
    // An earlier cdkd could not have deployed it.
    return;
  }
  const secrets: RecordedSecretValues = context.recordedSecretValues ?? new Map();
  recordNestedStackParameterExpressions(secrets, NESTED_STACK_RESOURCE_TYPE, resolved, {
    Parameters: parameters,
  });
  recordPassedNoEchoParameters(
    secrets,
    parameters,
    noEchoPositionSources(run.noEchoRun, resources, template, conditions)
  );
  const sources = maskedInputSources(
    run.resolverContextDeps(),
    template,
    resources,
    conditions,
    stackName
  );
  const text = numberParameterText(template, run.options.parameters, true);
  passedOn.set(bag, {
    parameters: passedParameterTexts(resolved.Parameters ?? {}, parameters, text, conditions),
    ...(carriesInheritedRedaction(secrets) && { inheritedSecrets: secrets }),
    inheritedReferenceProvenance: snapshotPassProvenance(secrets),
    ...(sources && { passedParameterClasses: await classifyPassedParameters(parameters, sources) }),
    passedNoEchoParameters: passedNoEchoParametersOf(secrets),
  });
}
