import { isPlainObject } from '../../../provisioning/cc-patch-model.js';
import { carriesSecretMask, recordDerivedMaskOnlyValue } from '../../secret-redaction/mask-only.js';
import {
  recordTrimmedAlias,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../secret-redaction/pairs.js';

/** `scalar`: the held number or boolean is already the attribute's text. */
type TextShape = 'url-list' | 'json' | 'scalar';

/**
 * Attributes CloudFormation answers as text while the property of the same name holds something
 * else. Every SHAPE_MISMATCHED_GETATT_ATTRIBUTES entry needs a row.
 */
export const TEXT_ATTRIBUTE_SHAPES: Readonly<Record<string, Readonly<Record<string, TextShape>>>> =
  {
    'AWS::DocDB::DBCluster': { Port: 'scalar' },
    'AWS::Events::EventBus': { Policy: 'json' },
    'AWS::MediaLive::Input': { Destinations: 'url-list', Sources: 'url-list' },
  };

/**
 * A held mask is found only as a whole leaf, so such a value keeps its shape. JSON escapes a secret
 * holding a quote or a backslash, so the redaction must know that spelling too.
 */
function jsonText(value: unknown, secrets: RecordedSecretValues | undefined): unknown {
  if (!isPlainObject(value) || carriesSecretMask(value)) return value;
  const text = JSON.stringify(value);
  for (const [secret, expression] of [...(secrets ?? [])]) {
    const spelled = JSON.stringify(secret).slice(1, -1);
    if (spelled === secret || secrets!.has(spelled) || !text.includes(spelled)) continue;
    if (expression === SECRET_MASK) {
      recordDerivedMaskOnlyValue(secrets!, spelled);
      continue;
    }
    secrets!.set(spelled, expression);
    recordTrimmedAlias(secrets!, spelled, expression);
  }
  return text;
}

/** `value` as CloudFormation answers the attribute. */
export function asAttributeText(
  resourceType: string,
  attributeName: string,
  value: unknown,
  secrets?: RecordedSecretValues
): unknown {
  const row = Object.hasOwn(TEXT_ATTRIBUTE_SHAPES, resourceType)
    ? TEXT_ATTRIBUTE_SHAPES[resourceType]!
    : {};
  const shape = Object.hasOwn(row, attributeName) ? row[attributeName] : undefined;
  if (shape === 'json') return jsonText(value, secrets);
  if (shape !== 'url-list' || !Array.isArray(value)) return value;
  return (value as unknown[]).map((entry) =>
    isPlainObject(entry) && typeof entry['Url'] === 'string' ? entry['Url'] : entry
  );
}
