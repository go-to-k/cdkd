import { coerceCfnBoolean } from '../../config-shape.js';
import {
  mentionsDynamicReference,
  mentionsMask,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';

const TYPE = 'AWS::CodeBuild::Project';

/**
 * `BatchGetProjects` may omit S3Logs `encryptionDisabled` or report `false` for the same setting;
 * compare absent as `false`.
 */
export function canonicalizeDriftPair(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  template: Record<string, unknown> = {}
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  if (resourceType !== TYPE) return { baseline, aws };
  const triggers = withoutUnmanagedTriggers(
    withTriggersFromTemplate(
      withSecondaryAuthFromTemplate(withoutUnsentBatchReportMode(baseline), template, aws),
      template,
      aws
    ),
    aws
  );
  return canonicalizeS3LogsEncryption(triggers.baseline, triggers.aws);
}

/**
 * A template `{{resolve:...}}` or mask is not what AWS holds: complete from live, never send or
 * compare the literal.
 */
function withSecondaryAuthFromTemplate(
  bag: Record<string, unknown>,
  template: Record<string, unknown>,
  aws: Record<string, unknown> | undefined
): Record<string, unknown> {
  // The current read always emits `Triggers`, so in a baseline that has it, a missing `Auth` was
  // really removed, unless `completeOlderBaseline` left it out because the record masks it.
  const isCurrent = 'Triggers' in bag;
  const recorded = bag['SecondarySources'];
  const declared = template['SecondarySources'];
  if (!Array.isArray(recorded) || !Array.isArray(declared)) return bag;
  const byId = (list: unknown, id: unknown): Record<string, unknown> | undefined =>
    Array.isArray(list)
      ? (list.find(
          (d: unknown) => isPlainObject(d) && id !== undefined && d['SourceIdentifier'] === id
        ) as Record<string, unknown> | undefined)
      : undefined;
  let changed = false;
  const completed = recorded.map((element: unknown) => {
    if (!isPlainObject(element) || 'Auth' in element) return element;
    const id = element['SourceIdentifier'];
    const declaredAuth = byId(declared, id)?.['Auth'];
    if (!isPlainObject(declaredAuth)) return element;
    const isMasked = mentionsMask(declaredAuth);
    if (isMasked ? aws === undefined : isCurrent) return element;
    const auth =
      aws !== undefined && (isMasked || holdsDynamicReference(declaredAuth))
        ? byId(aws['SecondarySources'], id)?.['Auth']
        : declaredAuth;
    if (!isPlainObject(auth)) return element;
    // A type changed outside cdkd is a difference, not the masked value.
    if (isCurrent && !mentionsMask(declaredAuth['Type']) && auth['Type'] !== declaredAuth['Type']) {
      return element;
    }
    changed = true;
    // This runs after the per-side pass, so strip an OAUTH `Resource` here too.
    return withoutOAuthResource({ ...element, Auth: structuredClone(auth) });
  });
  return changed ? { ...bag, SecondarySources: completed } : bag;
}

/** State keeps a reference as the template's record spells it; a mask is never copied. */
export function completeOlderBaseline(
  resourceType: string,
  baseline: Record<string, unknown>,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== TYPE) return baseline;
  return withSecondaryAuthFromTemplate(baseline, properties, undefined);
}

function withTriggersFromTemplate(
  bag: Record<string, unknown>,
  template: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  if ('Triggers' in bag) return bag;
  const declared = template['Triggers'];
  if (!isPlainObject(declared) || declared['Webhook'] == null) return bag;
  if (holdsDynamicReference(declared) || mentionsMask(declared)) return bag;
  const live = aws['Triggers'];
  const webhook = coerceCfnBoolean(declared['Webhook']);
  let completed: Record<string, unknown> = structuredClone(declared);
  if (webhook === true && isPlainObject(live) && live['Webhook'] === true) {
    completed = structuredClone(live);
    for (const [key, value] of Object.entries(structuredClone(declared))) {
      const liveValue = completed[key];
      completed[key] =
        isPlainObject(value) && isPlainObject(liveValue) ? { ...liveValue, ...value } : value;
    }
  }
  return { ...bag, Triggers: canonicalizeTriggers(completed) };
}

function withoutUnmanagedTriggers(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  const recorded = baseline['Triggers'];
  if (!isPlainObject(recorded) || recorded['Webhook'] != null) return { baseline, aws };
  const { Triggers: _b, ...baselineRest } = baseline;
  const { Triggers: _a, ...awsRest } = aws;
  return { baseline: baselineRest, aws: 'Triggers' in aws ? awsRest : aws };
}

/**
 * CreateWebhook and UpdateWebhook read back different spellings of the same defaults. An OAUTH
 * `Resource` is never printed.
 */
export function canonicalizeDriftProperties(
  resourceType: string,
  bag: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== TYPE) return bag;
  let out = bag;
  const triggers = canonicalizeTriggers(bag['Triggers']);
  if (triggers !== bag['Triggers']) out = { ...out, Triggers: triggers };
  const source = withoutOAuthResource(bag['Source']);
  if (source !== bag['Source']) out = { ...out, Source: source };
  const secondary = bag['SecondarySources'];
  if (Array.isArray(secondary)) {
    const mapped = secondary.map((element: unknown) =>
      withoutSecondaryDefaults(withoutOAuthResource(element))
    );
    if (mapped.some((element, i) => element !== secondary[i])) {
      out = { ...out, SecondarySources: mapped };
    }
  }
  return out;
}

/** `BatchGetProjects` fills `false` for these on a GITHUB secondary source that declares neither. */
function withoutSecondaryDefaults(source: unknown): unknown {
  if (!isPlainObject(source)) return source;
  let out = source;
  for (const key of ['ReportBuildStatus', 'InsecureSsl'] as const) {
    if (key in out && coerceCfnBoolean(out[key]) === false) {
      const { [key]: _dropped, ...rest } = out;
      out = rest;
    }
  }
  return out;
}

function holdsDynamicReference(value: unknown): boolean {
  if (typeof value === 'string') return mentionsDynamicReference(value);
  if (Array.isArray(value)) return value.some(holdsDynamicReference);
  if (isPlainObject(value)) return Object.values(value).some(holdsDynamicReference);
  return false;
}

function withoutOAuthResource(source: unknown): unknown {
  if (!isPlainObject(source)) return source;
  const auth = source['Auth'];
  if (!isPlainObject(auth) || auth['Type'] !== 'OAUTH' || !('Resource' in auth)) return source;
  const { Resource: _dropped, ...rest } = auth;
  return { ...source, Auth: rest };
}

function canonicalizeTriggers(triggers: unknown): unknown {
  if (!isPlainObject(triggers)) return triggers;
  let out = triggers;
  const webhook = coerceCfnBoolean(triggers['Webhook']);
  if (webhook === false) {
    return Object.keys(triggers).length === 1 && triggers['Webhook'] === false
      ? triggers
      : { Webhook: false };
  }
  if (webhook !== undefined && webhook !== triggers['Webhook']) out = { ...out, Webhook: webhook };
  if (out['BuildType'] === 'BUILD') {
    const { BuildType: _dropped, ...rest } = out;
    out = rest;
  }
  const groups = out['FilterGroups'];
  if (Array.isArray(groups)) {
    if (groups.length === 0) {
      const { FilterGroups: _dropped, ...rest } = out;
      out = rest;
    } else {
      let changed = false;
      const mapped = groups.map((group: unknown) => {
        if (!Array.isArray(group)) return group;
        const filters = group.map((filter: unknown) => {
          if (!isPlainObject(filter) || !('ExcludeMatchedPattern' in filter)) return filter;
          const excluded = coerceCfnBoolean(filter['ExcludeMatchedPattern']);
          if (excluded === false) {
            const { ExcludeMatchedPattern: _dropped, ...rest } = filter;
            return rest;
          }
          return excluded === true && filter['ExcludeMatchedPattern'] !== true
            ? { ...filter, ExcludeMatchedPattern: true }
            : filter;
        });
        if (filters.some((f, i) => f !== group[i])) {
          changed = true;
          return filters;
        }
        return group;
      });
      if (changed) out = { ...out, FilterGroups: mapped };
    }
  }
  return out;
}

/**
 * CodeBuild accepts `BatchReportMode` only when the PRIMARY source reports build status; secondary
 * sources do not count.
 */
export function sourceReportsBuildStatus(source: unknown): boolean {
  if (!isPlainObject(source)) return false;
  return coerceCfnBoolean(source['ReportBuildStatus']) === true;
}

function withoutUnsentBatchReportMode(bag: Record<string, unknown>): Record<string, unknown> {
  const batch = bag['BuildBatchConfig'];
  if (!isPlainObject(batch) || !('BatchReportMode' in batch)) return bag;
  if (sourceReportsBuildStatus(bag['Source'])) return bag;
  const { BatchReportMode: _dropped, ...rest } = batch;
  return { ...bag, BuildBatchConfig: rest };
}

function canonicalizeS3LogsEncryption(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  const recorded = s3LogsOf(baseline);
  const live = s3LogsOf(aws);
  if (recorded === undefined || live === undefined) return { baseline, aws };
  const recordedValue = recorded['EncryptionDisabled'];
  const liveValue = live['EncryptionDisabled'];
  if (recordedValue === undefined && liveValue === false) {
    return { baseline: withEncryptionDisabledFalse(baseline, recorded), aws };
  }
  if (liveValue === undefined && recordedValue === false) {
    return { baseline, aws: withEncryptionDisabledFalse(aws, live) };
  }
  return { baseline, aws };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function s3LogsOf(bag: Record<string, unknown>): Record<string, unknown> | undefined {
  const logs = bag['LogsConfig'];
  if (!isPlainObject(logs)) return undefined;
  const s3 = logs['S3Logs'];
  return isPlainObject(s3) ? s3 : undefined;
}

function withEncryptionDisabledFalse(
  bag: Record<string, unknown>,
  s3Logs: Record<string, unknown>
): Record<string, unknown> {
  const logs = bag['LogsConfig'] as Record<string, unknown>;
  return {
    ...bag,
    LogsConfig: { ...logs, S3Logs: { ...s3Logs, EncryptionDisabled: false } },
  };
}
