import {
  PREVIOUS_NOECHO_VALUE,
  canonicalJson,
  containsMask,
  maskReferenceTexts,
  maskWholeValue,
  noEchoCoordinatesOf,
  readsNoEchoSource,
  type NoEchoPositionSources,
} from './noecho-leaves.js';
import { isMaskLeaf } from './recorded-secrecy.js';

export function noEchoOutputsComparison(
  templateValues: Readonly<Record<string, unknown>>,
  sources: NoEchoPositionSources
): (
  current: Record<string, unknown> | undefined,
  desired: Record<string, unknown>
) => {
  current: Record<string, unknown> | undefined;
  desired: Record<string, unknown>;
  masked: string[];
} {
  return (current, desired) => {
    const coordinates = noEchoCoordinatesOf(templateValues, desired, sources);
    const maskedKeys = new Set(
      coordinates
        .map((coordinate) => coordinate[0])
        .filter((key): key is string => typeof key === 'string')
    );
    // An output derived from a masked attribute persists as the mask whole, as in the deploy's
    // `maskOutputsByPosition`.
    const attributesOnly: NoEchoPositionSources = { ...sources, parameters: new Set() };
    for (const [key, value] of Object.entries(templateValues)) {
      if (
        typeof desired[key] === 'string' &&
        !isMaskLeaf(desired[key]) &&
        readsNoEchoSource(value, attributesOnly)
      ) {
        maskedKeys.add(key);
      }
    }
    const maskedValues = new Set([...maskedKeys].map((key) => canonicalJson(desired[key])));
    for (const key of Object.keys(desired)) {
      if (!Object.hasOwn(templateValues, key) && maskedValues.has(canonicalJson(desired[key]))) {
        maskedKeys.add(key);
      }
    }
    if (maskedKeys.size === 0) return { current, desired, masked: [] };
    const maskedDesired: Record<string, unknown> = { ...desired };
    const parametersOnly: NoEchoPositionSources = { ...sources, attributeIsNoEcho: () => false };
    const hidden = new Set(
      [...maskedKeys]
        .filter((key) => readsNoEchoSource(templateValues[key], parametersOnly))
        .map((key) => canonicalJson(desired[key]))
    );
    for (const key of maskedKeys) {
      const masked = maskWholeValue(desired[key]);
      // The text of a reference in a NoEcho parameter is hidden, also under an export's name.
      maskedDesired[key] = hidden.has(canonicalJson(desired[key]))
        ? maskReferenceTexts(masked)
        : masked;
    }
    let normalized = current;
    if (current !== undefined && current !== null && typeof current === 'object') {
      for (const key of maskedKeys) {
        if (!Object.hasOwn(current, key)) continue;
        const stored = current[key];
        if (containsMask(stored)) continue;
        normalized = { ...(normalized ?? {}) };
        normalized[key] =
          canonicalJson(stored) === canonicalJson(desired[key])
            ? maskedDesired[key]
            : PREVIOUS_NOECHO_VALUE;
      }
    }
    return { current: normalized, desired: maskedDesired, masked: [...maskedKeys] };
  };
}

/** The `Value` of each output of `template`. */
export function outputValuesOf(template: { Outputs?: unknown }): Record<string, unknown> {
  const values = Object.create(null) as Record<string, unknown>;
  for (const [name, definition] of Object.entries((template.Outputs as object | undefined) ?? {})) {
    values[name] = (definition as { Value?: unknown } | undefined)?.Value;
  }
  return values;
}
