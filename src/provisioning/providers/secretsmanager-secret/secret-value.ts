import type { SecretsManagerSecretProvider } from '../secretsmanager-secret-provider.js';
import { isDeepStrictEqual } from 'node:util';
import { getCurrentResourceSecrets } from '../../../deployment/resource-secrets-scope.js';
import { redactForState } from '../../../deployment/secret-redaction.js';
import { coerceCfnInteger, requireConfigObject } from '../../config-shape.js';
import {
  asJson,
  generateCharset,
  generateMemberRefusal,
  randomIndex,
  requireSecretStringShape,
} from './shared.js';

/**
 * Run the same predicates as the wire read; copy the retained block (callers spread one level);
 * warn on dropping the key.
 */
export function retainPreviousGenerateBlock(
  this: SecretsManagerSecretProvider,
  logicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Record<string, unknown> {
  const usableContainer = requireConfigObject(
    previousProperties['GenerateSecretString'],
    'AWS::SecretsManager::Secret GenerateSecretString',
    {
      onUnusable: () => {},
    }
  );
  const usablePrevious =
    usableContainer !== undefined && generateMemberRefusal(usableContainer) === undefined
      ? usableContainer
      : undefined;
  const effective = { ...properties };
  if (usablePrevious === undefined) {
    delete effective['GenerateSecretString'];
    this.logger.warn(
      `AWS::SecretsManager::Secret ${logicalId}: GenerateSecretString is dropped from the ` +
        `recorded properties. The desired block is unusable and the previously recorded one ` +
        `is absent or unusable, so the record now carries no GenerateSecretString; fix the ` +
        `template so the next deploy records one.`
    );
  } else {
    effective['GenerateSecretString'] = { ...usablePrevious };
  }
  return effective;
}

/**
 * Compare the block as state persists it (redacted), else a secret reference re-rolls the password
 * every update. Send a literal only when changed.
 */
export function changedSecretValue(
  this: SecretsManagerSecretProvider,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  stateBorneDesired: boolean,
  warn: (message: string) => void
): { value: string | undefined; skippedGenerate: boolean } {
  const rawGenerate = properties['GenerateSecretString'];
  // `!= null`, not truthiness: a falsy malformed block must not fall through to the literal.
  if (rawGenerate != null) {
    const generateConfig = rawGenerate as Record<string, unknown>;
    const previous = previousProperties['GenerateSecretString'];
    const unchanged =
      isDeepStrictEqual(asJson(generateConfig), asJson(previous)) ||
      isDeepStrictEqual(asJson(this.asPersisted(generateConfig)), asJson(previous));
    if (unchanged) return { value: undefined, skippedGenerate: false };
    // Skip, never mint, on a malformed state-borne block: the user cannot edit it, and a bare
    // default password would replace the live value.
    const skip = (m: string): void =>
      warn(
        `${m} No new secret value is generated; the secret keeps the value AWS ` +
          `currently holds.`
      );
    const downgrade = stateBorneDesired ? { onUnusable: skip } : {};
    const usable = requireConfigObject(
      generateConfig,
      'AWS::SecretsManager::Secret GenerateSecretString',
      downgrade
    );
    const generated =
      usable === undefined ? undefined : this.generateSecretString(usable, downgrade);
    return generated === undefined
      ? { value: undefined, skippedGenerate: true }
      : { value: generated, skippedGenerate: false };
  }
  const literal = properties['SecretString'];
  if (literal === undefined) return { value: undefined, skippedGenerate: false };
  // Decide unchanged before judging shape: old records may hold a non-string that an unrelated
  // update must not reject.
  if (isDeepStrictEqual(asJson(literal), asJson(previousProperties['SecretString']))) {
    return { value: undefined, skippedGenerate: false };
  }
  // An empty string is a value the user wrote, so send it.
  return { value: requireSecretStringShape(literal), skippedGenerate: false };
}

/** The secrets map is never enumerated or logged. */
export function asPersisted<T>(this: SecretsManagerSecretProvider, bag: T): T {
  const secrets = getCurrentResourceSecrets();
  return secrets !== undefined && secrets.size > 0
    ? redactForState(bag, { provenance: 'value-scan', secrets: secrets })
    : bag;
}

export function generateSecretString(
  this: SecretsManagerSecretProvider,
  config: Record<string, unknown>,
  options?: { onUnusable?: (message: string) => void }
): string | undefined {
  const refusal = generateMemberRefusal(config);
  if (refusal !== undefined) {
    if (options?.onUnusable) {
      options.onUnusable(
        `${refusal}. Leaving this configuration unapplied here; the same value is REFUSED on a ` +
          `template-path create.`
      );
      return undefined;
    }
    throw new Error(refusal);
  }

  const length = coerceCfnInteger(config['PasswordLength']) ?? 32;
  const { required, pool } = generateCharset(config);

  const out: string[] = [];
  for (let i = 0; i < length; i++) out.push(pool[randomIndex(pool.length)]!);
  const positions = Array.from({ length }, (_, i) => i);
  for (const classChars of required) {
    const slot = positions.splice(randomIndex(positions.length), 1)[0]!;
    out[slot] = classChars[randomIndex(classChars.length)]!;
  }
  const password = out.join('');

  const generateStringKey = config['GenerateStringKey'] as string | undefined;
  const secretStringTemplate = config['SecretStringTemplate'] as string | undefined;
  if (generateStringKey === undefined || secretStringTemplate === undefined) return password;
  const template = JSON.parse(secretStringTemplate) as Record<string, unknown>;
  template[generateStringKey] = password;
  return JSON.stringify(template);
}
