import { carriesResolvedSecret } from '../../../provisioning/custom-resource-secure-references.js';
import type { RecordedSecretValues } from '../../secret-redaction.js';
import { freshNoEchoParameters } from '../masking.js';
import { noEchoValueAndSplitPieceBag } from '../masking.js';
import { noEchoParameterNamesOf } from '../noecho.js';
import { noEchoParameterTextsOf } from '../noecho/earlier-public-leaves.js';
import { poisonRenderedSpellingsCollidingIn } from '../../intrinsic-resolver/parameter-secrets.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isNoEchoDeclared } from '../../noecho-declared.js';
import { parameterInputsFor } from '../../masked-property-fingerprints.js';
import { childTemplateLoader } from '../../nested-output-templates.js';
import { noEchoParameterValueSeed } from '../../outputs-export-alias.js';
import { getCurrentNestedStackContext } from '../../../provisioning/nested-stack-context.js';
import {
  carriesInheritedRedaction,
  dynamicReferenceTokens,
  MIN_NEEDLE_LENGTH,
} from '../../secret-redaction.js';
import { printingCorpusOf } from '../../secret-redaction/log-only.js';
import { noteUnsourcedSecret } from '../../secret-redaction/masked-sources.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackState } from '../../../types/state.js';
import { resolveNoEchoText } from '../../intrinsic-resolver/held-references.js';
import {
  heldNoEchoReadBy,
  heldNoEchoTexts,
  holdsSecureReference,
} from '../../held-noecho-references.js';
import {
  createNoEchoValueMacs,
  noEchoMacsOfTexts,
  passedSecretParametersOf,
} from '../../noecho-value-macs.js';
import { textForm } from '../../encoded-reference-text.js';
import { type Padding, paddedBindingsOf } from '../../untrimmed-bindings.js';

export async function resolveDeployParameters(
  engine: DeployEngine,
  template: CloudFormationTemplate
): Promise<{
  parameterValues: Record<string, unknown>;
  backfillNoEchoValues: ReturnType<typeof noEchoParameterValueSeed>;
}> {
  const parameterValues = await engine.resolver.resolveParameters(
    template,
    engine.options.parameters,
    {
      ...(engine.options.inheritedSecrets &&
        carriesInheritedRedaction(engine.options.inheritedSecrets) && {
          inheritedSecrets: engine.options.inheritedSecrets,
        }),
      ...(engine.options.passedNoEchoParameters && {
        hidden: engine.options.passedNoEchoParameters,
      }),
    }
  );
  engine.logger.debug(
    safeMsg`Resolved ${Object.keys(parameterValues).length} parameters: ${Object.keys(parameterValues).join(', ')}`
  );
  await resolveHeldNoEcho(engine, template, parameterValues);
  return {
    parameterValues,
    backfillNoEchoValues: settleParameters(engine, template, parameterValues),
  };
}

/** Derives what the run keeps of the bound parameters. */
export function settleParameters(
  engine: DeployEngine,
  template: CloudFormationTemplate,
  parameterValues: Record<string, unknown>
): ReturnType<typeof noEchoParameterValueSeed> {
  poisonRenderedSpellingsCollidingIn(template, parameterValues, engine.options.inheritedSecrets);
  engine.noEchoRun.inheritedNoEchoParameters = new Set([
    ...(freshNoEchoParameters(engine.maskingDeps(), parameterValues) ?? []),
    ...(engine.options.passedNoEchoParameters ?? []),
  ]);
  // Run after parameters (no hash of NoEcho values gets persisted) and before the diff and orphan
  // adoption, which read it.
  const backfillNoEchoValues = noEchoParameterValueSeed(
    template.Parameters,
    parameterValues,
    engine.options.inheritedSecrets,
    engine.options.parameters
  );
  engine.secretsRun.fingerprintNoEchoValues = backfillNoEchoValues;
  engine.secretsRun.noEchoSplitPieces = noEchoValueAndSplitPieceBag(template, parameterValues);
  for (const bag of [backfillNoEchoValues, engine.secretsRun.noEchoSplitPieces]) {
    for (const value of bag === undefined ? [] : printingCorpusOf(bag).keys()) {
      noteUnsourcedSecret(value);
    }
  }
  // Text beside a reference in a parameter may be a password written out.
  for (const [name, value] of Object.entries(parameterValues ?? {})) {
    if (typeof value !== 'string' || !value.includes('{{resolve:')) continue;
    const shortest = isNoEchoDeclared(template.Parameters?.[name]?.NoEcho) ? 1 : MIN_NEEDLE_LENGTH;
    dynamicReferenceTokens(value)
      .reduce((texts, token) => texts.flatMap((text) => text.split(token)), [value])
      .filter((text) => text.length >= shortest)
      .forEach(noteUnsourcedSecret);
  }
  engine.secretsRun.noEchoParameterTexts = noEchoParameterTextsOf(
    template,
    parameterValues,
    new Set([...noEchoParameterNamesOf(template), ...engine.noEchoRun.inheritedNoEchoParameters])
  );
  // Decide from the REAL values so the diff (redacted bag) and provisioning fingerprints agree.
  engine.secretsRun.fingerprintParameters = parameterInputsFor({
    template,
    values: parameterValues,
    nestedChild: engine.options.parentStackInfo !== undefined,
    supplied: engine.options.parameters,
    passedClasses: engine.options.passedParameterClasses,
    passedTexts: engine.options.passedParameterTexts,
  });
  engine.secretsRun.fingerprintChildTemplates = childTemplateLoader(
    getCurrentNestedStackContext()?.nestedTemplates
  );
  return backfillNoEchoValues;
}

/** Reads the values. Never throws: a resource that needs an unread one does. */
async function readHeldNoEcho(
  engine: DeployEngine,
  template: CloudFormationTemplate,
  own: ReadonlyMap<string, unknown>
): Promise<{ values: Map<string, unknown>; failed: Map<string, Error>; secure: string[] }> {
  const values = new Map<string, unknown>();
  const failed = new Map<string, Error>();
  const secure: string[] = [];
  // The text is hidden too, so no record may name it.
  for (const text of own.values()) noteUnsourcedSecret(text);
  // A parameter that only a condition reads is compared as text.
  const read = heldNoEchoReadBy([template.Resources, template.Outputs], own, undefined);
  await Promise.all(
    read.map(async (name) => {
      const context = { template, resources: {} };
      const secrets: RecordedSecretValues = new Map();
      try {
        values.set(
          name,
          await resolveNoEchoText(engine.resolver, name, own.get(name), context, secrets)
        );
        // `ssm` also names a SecureString.
        if (carriesResolvedSecret(secrets)) secure.push(name);
      } catch (error) {
        failed.set(name, error as Error);
      }
    })
  );
  return { values, failed, secure };
}

async function resolveHeldNoEcho(
  engine: DeployEngine,
  template: CloudFormationTemplate,
  parameterValues: Record<string, unknown>
): Promise<void> {
  const nested = engine.options.parentStackInfo !== undefined;
  const own = heldNoEchoTexts(
    template,
    parameterValues,
    nested ? (engine.options.parameters ?? {}) : undefined
  );
  const passed = engine.options.passedHeldTexts;
  if (own.size === 0 && passed === undefined) return;
  const { values, failed, secure } =
    engine.options.dryRun === true
      ? { values: new Map<string, unknown>(), failed: new Map<string, Error>(), secure: [] }
      : await readHeldNoEcho(engine, template, own);
  for (const [name, value] of values) parameterValues[name] = value;
  engine.noEchoRun.heldReferences = {
    own,
    texts: new Map([...(passed?.texts ?? []), ...own]),
    failed,
    secure: new Set([
      ...(passed?.secure ?? []),
      ...[...own].filter(([, text]) => holdsSecureReference(text)).map(([name]) => name),
      ...secure,
    ]),
  };
}

/** What conditions and rules compare: the text of this stack's own parameters. */
export function parametersForConditions(
  engine: DeployEngine,
  parameterValues: Record<string, unknown>
): Record<string, unknown> {
  const { own } = engine.noEchoRun.heldReferences;
  return own.size === 0 ? parameterValues : { ...parameterValues, ...Object.fromEntries(own) };
}

export function setUpRunValueMacs(
  engine: DeployEngine,
  {
    template,
    parameterValues,
    stackName,
    currentState,
  }: {
    template: CloudFormationTemplate;
    parameterValues: Record<string, unknown>;
    stackName: string;
    currentState: StackState;
  }
): void {
  engine.noEchoRun.passedSecretParameters = passedSecretParametersOf({
    template,
    parameterValues,
    passedClasses: engine.options.passedParameterClasses,
    inheritedNoEcho: engine.noEchoRun.inheritedNoEchoParameters,
    nestedChild: engine.options.parentStackInfo !== undefined,
  });
  const padding = untrimmedTextsOf(engine, parameterValues);
  engine.noEchoRun.noEchoMacs = createNoEchoValueMacs({
    template,
    parameterValues,
    inherited: engine.noEchoRun.inheritedNoEchoParameters,
    heldTexts: engine.noEchoRun.heldReferences.texts,
    passedTexts: new Map(
      [...(engine.options.passedParameterTexts ?? [])].filter(
        ([name]) => engine.options.passedParameterClasses?.get(name) === 'held'
      )
    ),
    passedSecret: engine.noEchoRun.passedSecretParameters,
    untrimmed: padding,
    stackName,
    region: engine.stackRegion,
    stackInstanceId: () => currentState.stackInstanceId,
    logger: engine.logger,
  });
  engine.noEchoRun.passedTextMacs = async (names) => {
    const passed = engine.options.passedParameterTexts ?? new Map<string, unknown>();
    const texts = await passedReferenceTexts(passed, names, template);
    // An earlier cdkd handed the text down untrimmed.
    for (const [name, text] of texts) {
      const around = padding.get(name);
      if (around !== undefined && typeof text === 'string') {
        texts.set(name, `${around.lead}${text}${around.trail}`);
      }
    }
    return texts.size === 0
      ? undefined
      : noEchoMacsOfTexts(texts, {
          stackName,
          region: engine.stackRegion,
          stackInstanceId: () => currentState.stackInstanceId,
          logger: engine.logger,
        });
  };
}

/** The whitespace an untrimmed binding kept around each value it gives otherwise. */
function untrimmedTextsOf(
  engine: DeployEngine,
  parameterValues: Record<string, unknown>
): Map<string, Padding> {
  const padding = new Map(paddedBindingsOf(parameterValues) ?? []);
  const passed = engine.options.untrimmed?.parameters ?? {};
  for (const [name, given] of Object.entries(passed)) {
    const bound = Object.hasOwn(parameterValues, name) ? parameterValues[name] : undefined;
    if (typeof bound !== 'string' || bound === '' || given === bound) continue;
    const at = given.indexOf(bound);
    const lead = at === -1 ? undefined : given.slice(0, at);
    const trail = at === -1 ? undefined : given.slice(at + bound.length);
    if (lead === undefined || trail === undefined || /[^\t\n\r ]/.test(lead + trail)) continue;
    padding.set(name, { lead, trail });
  }
  return padding;
}

/** What an earlier parent handed down for `names`: the text of a reference, not its value. */
async function passedReferenceTexts(
  passed: ReadonlyMap<string, unknown>,
  names: readonly string[],
  template: CloudFormationTemplate
): Promise<Map<string, unknown>> {
  const texts = new Map<string, unknown>();
  for (const name of names) {
    if (!passed.has(name)) continue;
    const text = await textForm(passed.get(name), {
      template,
      conditions: undefined,
      parameter: () => undefined,
      resolve: () => Promise.reject(new Error('not known here')),
    }).catch(() => undefined);
    if (text !== undefined) texts.set(name, text.value);
  }
  return texts;
}
