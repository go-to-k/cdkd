/**
 * The comparison every cdkd before #9422 made: it bound a parameter's text untrimmed, and before
 * #9493 wrote a Number parameter's number into Fn::Join / Fn::Sub. It only compares (records it
 * reads are copies, its lines are muted), and nothing it binds is sent or saved.
 */
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../types/state.js';
import type { DeployEngine } from '../deploy-engine.js';
import { withLogMuted } from '../../utils/log-mute.js';
import { collecting } from '../earlier-comparison.js';
import { declaresNoEcho } from '../noecho-declared.js';
import {
  carriesInheritedRedaction,
  recordLogOnlyValue,
  recordNestedStackParameterExpressions,
  recordPassedNoEchoParameters,
  redactForState,
  unionOfSecretBags,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../secret-redaction/nested-stack/parameter-tables.js';
import { paddedBindingsOf, untrimmedValues } from '../untrimmed-bindings.js';
import { settleParameters, setUpRunValueMacs } from './deploy-flow/parameters.js';
import { redactParametersForDiff, SecretsRunState } from './masking.js';
import { NoEchoRunState, noEchoPositionSources, seedPersistedNoEchoAttributes } from './noecho.js';
import type { DeployEngineOptions } from './options.js';
import { ReplacementRunState } from './replacement.js';
import { buildResolverContext } from './resolver-context.js';
import { numberParameterTexts, spellsNumbersOtherwise } from '../intrinsic-resolver/number-text.js';

/** What an untrimmed parent handed down. It holds secret values: never log or write it. */
export interface UntrimmedOptions {
  parameters: Record<string, string>;
  /** The pairs of the secrets those carry, as `parameters` spell them. */
  inheritedSecrets?: RecordedSecretValues;
}

export interface UntrimmedRun {
  engine: DeployEngine;
  parameterValues: Record<string, unknown>;
  conditions: Record<string, boolean>;
  template: CloudFormationTemplate;
}

const silent = new Proxy(
  {},
  { get: (_, name) => (name === 'child' ? () => silent : () => undefined) }
) as DeployEngine['logger'];

/** The parameter values an untrimmed binding gives, or undefined where it gives today's. */
export async function untrimmedParameterValues(
  engine: Pick<DeployEngine, 'options' | 'resolver'>,
  template: CloudFormationTemplate,
  parameterValues: Record<string, unknown>
): Promise<Record<string, unknown> | undefined> {
  const passed = engine.options.untrimmed?.parameters;
  const other = Object.keys(passed ?? {}).filter(
    (name) =>
      Object.hasOwn(template.Parameters ?? {}, name) &&
      passed![name] !== engine.options.parameters?.[name]
  );
  const padding = paddedBindingsOf(parameterValues);
  if (
    other.length === 0 &&
    padding === undefined &&
    // Every cdkd before #9493 wrote such a parameter's number into Fn::Join / Fn::Sub.
    !spellsNumbersOtherwise(
      numberParameterTexts(template, engine.options.parameters),
      parameterValues
    )
  ) {
    return undefined;
  }
  const values = untrimmedValues(parameterValues, padding);
  const inherited = engine.options.untrimmed?.inheritedSecrets ?? engine.options.inheritedSecrets;
  if (other.length > 0) {
    // The others are bound: binding them again could read Parameter Store again.
    const bound = await engine.resolver.resolveParameters(
      {
        ...template,
        Parameters: Object.fromEntries(other.map((name) => [name, template.Parameters![name]!])),
      },
      Object.fromEntries(other.map((name) => [name, passed![name]!])),
      {
        ...(inherited && { inheritedSecrets: inherited }),
        asGiven: true,
      }
    );
    for (const name of other) values[name] = bound[name];
  }
  return values;
}

/** A hidden value's untrimmed spelling is masked on every line this run prints too. */
export function recordUntrimmedSecretSpellings(
  engine: DeployEngine,
  template: CloudFormationTemplate,
  values: Record<string, unknown>
): void {
  const passedNoEcho = engine.noEchoRun.inheritedNoEchoParameters;
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    if (!declaresNoEcho(definition) && passedNoEcho?.has(name) !== true) continue;
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (typeof value !== 'string' || value === '') continue;
    recordLogOnlyValue((engine.secretsRun.fingerprintNoEchoValues ??= new Map()), value);
  }
}

export const untrimmedRunOf: typeof bindUntrimmedRun = (...args) =>
  withLogMuted(() => bindUntrimmedRun(...args));

async function bindUntrimmedRun(
  engine: DeployEngine,
  {
    stackName,
    template,
    effectiveTemplate,
    currentState,
    parameterValues,
    conditions,
  }: {
    stackName: string;
    template: CloudFormationTemplate;
    effectiveTemplate: CloudFormationTemplate;
    currentState: StackState;
    parameterValues: Record<string, unknown>;
    conditions: Record<string, boolean>;
  }
): Promise<UntrimmedRun | undefined> {
  const values = await untrimmedParameterValues(engine, template, parameterValues);
  if (values === undefined) return undefined;
  recordUntrimmedSecretSpellings(engine, template, values);
  const passed = engine.options.untrimmed;
  const options: DeployEngineOptions = {
    ...engine.options,
    ...(passed && {
      parameters: { ...engine.options.parameters, ...passed.parameters },
      ...(passed.inheritedSecrets && { inheritedSecrets: passed.inheritedSecrets }),
    }),
    earlier: undefined,
    untrimmed: undefined,
  };
  const run = Object.create(engine) as DeployEngine;
  Object.assign(run, {
    options,
    logger: silent,
    // Its own counters: a fallback it meets is not one the deploy reports.
    resolver: Object.create(engine.resolver) as DeployEngine['resolver'],
    diffCalculator: collecting(engine.diffCalculator, []),
    earlier: undefined,
    untrimmed: undefined,
    comparesOnly: true,
    secretsRun: new SecretsRunState(),
    noEchoRun: new NoEchoRunState(),
    replacementRun: new ReplacementRunState(),
    recordedImports: [...engine.recordedImports],
    recordedOutputReads: [...engine.recordedOutputReads],
  });
  run.noEchoRun.heldReferences = engine.noEchoRun.heldReferences;
  settleParameters(run, template, values);
  setUpRunValueMacs(run, { template, parameterValues: values, stackName, currentState });
  run.noEchoRun.constructPathTemplate = effectiveTemplate;
  run.noEchoRun.noEchoConditions = conditions;
  seedPersistedNoEchoAttributes(run.noEchoRun, currentState.resources);
  return { engine: run, parameterValues: values, conditions, template: effectiveTemplate };
}

/** As the deploy's comparison resolves, with the untrimmed bindings: references stay text. */
export function untrimmedDiffResolveOf(
  untrimmed: UntrimmedRun | undefined,
  resources: Record<string, ResourceState>,
  stackName: string
): ((value: unknown) => Promise<unknown>) | undefined {
  if (untrimmed === undefined) return undefined;
  const { engine: run, parameterValues, conditions, template } = untrimmed;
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
  context.bestEffort = true;
  context.skipDynamicReferences = true;
  return (value) => withLogMuted(() => run.resolver.resolve(value, context));
}

/** What an untrimmed binding gives for `node`. It can hold a secret's value. */
export function untrimmedValueOf(
  { engine: run, parameterValues, conditions, template }: UntrimmedRun,
  resources: Record<string, ResourceState>,
  stackName: string,
  node: unknown,
  /** As state records it: a secret as its reference's text. */
  asRecorded?: true
): Promise<unknown> {
  const context = buildResolverContext(
    run.resolverContextDeps(),
    { template, resources, parameters: parameterValues, conditions },
    stackName
  );
  const source = { value: structuredClone(node) };
  return withLogMuted(async () => {
    const value = await run.resolver.resolve(source.value, context);
    if (asRecorded !== true) return value;
    return redactForState(
      { value },
      {
        provenance: 'template-derived',
        secrets: unionOfSecretBags([context.recordedSecretValues, context.inheritedSecrets]),
        source,
        generation: 'same-generation',
      }
    ).value;
  });
}

const passedOn = new WeakMap<object, UntrimmedOptions>();

export const untrimmedOptionsOf = (bag: object | undefined): UntrimmedOptions | undefined =>
  bag === undefined ? undefined : passedOn.get(bag);

/** Hands a nested stack, beside `bag`, the parameters an untrimmed parent would have handed it. */
export async function passUntrimmedValues(
  engine: DeployEngine,
  bag: object,
  properties: Record<string, unknown>,
  resources: Record<string, ResourceState>,
  stackName: string
): Promise<void> {
  passedOn.delete(bag);
  const untrimmed = engine.untrimmed;
  if (untrimmed === undefined) return;
  const { engine: run, parameterValues, conditions, template } = untrimmed;
  const context = buildResolverContext(
    run.resolverContextDeps(),
    { template, resources, parameters: parameterValues, conditions },
    stackName
  );
  const node = structuredClone(properties['Parameters']);
  let resolved: unknown;
  try {
    resolved = await withLogMuted(() => run.resolver.resolve({ Parameters: node }, context));
  } catch {
    return;
  }
  const parameters = (resolved as { Parameters?: unknown } | null)?.Parameters;
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) return;
  const texts: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(parameters)) {
    if (typeof value === 'string') texts[name] = value;
  }
  // The pairs that let the nested stack mask what this run hands it.
  const secrets: RecordedSecretValues = context.recordedSecretValues ?? new Map();
  recordNestedStackParameterExpressions(secrets, NESTED_STACK_RESOURCE_TYPE, resolved, {
    Parameters: node,
  });
  recordPassedNoEchoParameters(
    secrets,
    node,
    noEchoPositionSources(run.noEchoRun, resources, template, conditions)
  );
  passedOn.set(bag, {
    parameters: texts,
    ...(carriesInheritedRedaction(secrets) && { inheritedSecrets: secrets }),
  });
}

/** Today's comparison over a copy of the records, with the untrimmed bindings. */
export type UntrimmedChanges = (
  resources: Record<string, ResourceState>
) => Promise<ReadonlyMap<string, ResourceChange> | undefined>;
