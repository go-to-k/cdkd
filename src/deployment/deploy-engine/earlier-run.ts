/**
 * The run an earlier cdkd would have made: it left the references a parameter or a mapping holds
 * as text, compared that with the record, and handed it to nested stacks.
 */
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
  const values = { ...texts };
  const options: DeployEngineOptions = {
    ...engine.options,
    ...(passed && {
      inheritedSecrets: undefined,
      passedParameterClasses: undefined,
      ...passed,
    }),
    earlier: undefined,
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
      { ...(options.inheritedSecrets && { inheritedSecrets: options.inheritedSecrets }) }
    );
    for (const name of other) values[name] = bound[name];
  }
  const run = Object.create(engine) as DeployEngine;
  Object.assign(run, {
    options,
    logger: silent,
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
    secretsRun: new SecretsRunState(),
    noEchoRun: new NoEchoRunState(),
    recordedImports: [...engine.recordedImports],
    recordedOutputReads: [...engine.recordedOutputReads],
  });
  settleParameters(run, template, values);
  setUpRunValueMacs(run, { template, parameterValues: values, stackName, currentState });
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
  run.noEchoRun.constructPathTemplate = effective;
  run.noEchoRun.noEchoConditions = verdicts;
  seedPersistedNoEchoAttributes(run.noEchoRun, currentState.resources);
  return { engine: run, parameterValues: values, conditions: verdicts, template: effective };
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
    sent: await earlierSentOf(engine.earlier!, resources, stackName, node),
  };
}

const passedOn = new WeakMap<object, EarlierOptions>();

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
  const text = numberParameterText(template, run.options.parameters);
  const sent = (
    parameters !== null && typeof parameters === 'object' && !Array.isArray(parameters)
      ? parameters
      : {}
  ) as Record<string, unknown>;
  passedOn.set(bag, {
    // As the nested stack provider passes them, a Number parameter as the text it was given.
    parameters: Object.fromEntries(
      Object.entries(resolved.Parameters ?? {}).map(([name, value]) => [
        name,
        (typeof value === 'number' && Object.hasOwn(sent, name)
          ? numberParameterTextOf(sent[name], text, conditions)
          : undefined) ?? String(value),
      ])
    ),
    ...(carriesInheritedRedaction(secrets) && { inheritedSecrets: secrets }),
    inheritedReferenceProvenance: snapshotPassProvenance(secrets),
    ...(sources && { passedParameterClasses: await classifyPassedParameters(parameters, sources) }),
    passedNoEchoParameters: passedNoEchoParametersOf(secrets),
  });
}
