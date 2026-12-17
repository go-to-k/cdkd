import { coerceCfnBoolean } from '../../config-shape.js';
import {
  mentionsDynamicReference,
  mentionsMask,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';

const TYPE = 'AWS::CodeBuild::Project';

/**
 * The project's pair canonicalizer: {@link withoutUnsentBatchReportMode}
 * (go-to-k/cdkd#7729), {@link withSecondaryAuthFromTemplate} and
 * {@link withoutUnmanagedTriggers} (go-to-k/cdkd#8510), then the
 * `EncryptionDisabled` rule below.
 *
 * Compare a project's `LogsConfig.S3Logs.EncryptionDisabled` with an ABSENT
 * value as `false`, the documented default (go-to-k/cdkd#6659).
 *
 * `BatchGetProjects` omitted `encryptionDisabled` for a project created
 * without a `logsConfig`, and reported `false` after `drift --revert` re-sent
 * the recorded `LogsConfig` without it (measured on real AWS). A baseline
 * captured before that write then read as drifted against the same live
 * setting on every run, and each revert sent the same block again.
 *
 * Only that absent / `false` pair is folded, by completing the absent side
 * with `false`: a `true` on either side is compared as before, so an
 * out-of-band change of the setting still drifts, and `drift --revert`, which
 * sends the returned baseline, sends the `false` explicitly. A side with no
 * `LogsConfig.S3Logs` object (a template baseline that declares none) is left
 * as it is: the comparator does not walk it there. Pure; returns both inputs
 * by identity when nothing applies.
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
 * go-to-k/cdkd#8510: complete each `SecondarySources` element of a baseline
 * captured before the read returned `Auth` (an element with no `Auth`) from
 * the template's element of the same `SourceIdentifier`. AWS echoes a sent
 * auth verbatim (measured), so a capture by the current read never lacks one
 * the template declares; and a list element cannot be named by
 * `getDriftLateReadPaths`. The template's value, not the live one, so a
 * change made before this baseline's capture is still reported; but a
 * template value holding a `{{resolve:...}}` reference or cdkd's mask is the
 * unresolved record, never what AWS holds, so that element is completed
 * from the live one (the late-read policy), never sent or compared as the
 * literal. Returns the input by identity when nothing applies.
 */
function withSecondaryAuthFromTemplate(
  bag: Record<string, unknown>,
  template: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  // The current read always emits `Triggers`: a baseline holding it was not
  // captured before the change, so an element without `Auth` there is an
  // auth removed (or accepted as removed), never one the read missed.
  if ('Triggers' in bag) return bag;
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
    const auth =
      holdsDynamicReference(declaredAuth) || mentionsMask(declaredAuth)
        ? byId(aws['SecondarySources'], id)?.['Auth']
        : declaredAuth;
    if (!isPlainObject(auth)) return element;
    changed = true;
    // After the per-side pass, so an OAUTH `Resource` is withheld here too.
    return withoutOAuthResource({ ...element, Auth: structuredClone(auth) });
  });
  return changed ? { ...bag, SecondarySources: completed } : bag;
}

/**
 * go-to-k/cdkd#8510: complete a baseline captured before the read returned
 * the webhook (one with no `Triggers`: the current read always emits it) from
 * a template `Triggers` that names `Webhook`, so a webhook deleted or changed
 * out of band on an existing stack is reported. The members the template does
 * not declare take the live value (AWS fills a pull-request build policy on
 * every new webhook, measured), and the result is put through
 * {@link canonicalizeTriggers} like the per-side pass. A template naming no
 * `Webhook` manages nothing and completes nothing; one holding a
 * `{{resolve:...}}` reference or cdkd's mask is not what AWS holds, so it is
 * left uncompared until the next capture. Returns the input by identity when
 * nothing applies.
 */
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
  // Object members merge member-wise: a declared `ScopeConfiguration` naming
  // only `Name` keeps the `Scope` cdkd sent for it (GITHUB_ORGANIZATION).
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

/**
 * go-to-k/cdkd#8510: a `Triggers` naming no `Webhook` leaves the webhook
 * unmanaged (`readTriggers`: no webhook call runs, as CloudFormation), so a
 * baseline holding one (a template baseline: the read always names
 * `Webhook`) compares neither side's `Triggers`.
 */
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
 * go-to-k/cdkd#8510: one side's spellings that mean the same to CodeBuild,
 * applied to both sides (`canonicalizeDriftProperties`):
 *
 * - `Triggers`: with `Webhook: false` only `Webhook` is compared; a filter's `ExcludeMatchedPattern: false` (CreateWebhook fills
 *   it), `BuildType: BUILD` (the default CloudFormation's own UpdateWebhook
 *   sends for an undeclared one, while CreateWebhook leaves it unset) and an
 *   empty `FilterGroups` (what UpdateWebhook sends for none, while
 *   CreateWebhook leaves it unset) are dropped; a string `Webhook` /
 *   `ExcludeMatchedPattern` is compared as the boolean.
 * - An `OAUTH` source auth (`Source`, each `SecondarySources` element) is
 *   compared on its `Type` only: its read is unmeasured (an account-level
 *   OAuth connection), and a `Resource` there is no ARN, so it is never
 *   printed.
 *
 * Returns the input by identity when nothing applies.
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

/**
 * A secondary source's `ReportBuildStatus` / `InsecureSsl` at `false`, which
 * `BatchGetProjects` fills on a GITHUB secondary source declaring neither
 * (measured): a list element compares whole, so a template baseline's element
 * would differ from every read.
 */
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

/** A `{{resolve:...}}` reference in any string leaf of `value`. */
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
  // No webhook: `readTriggers` sends nothing for the other members, and there
  // is no webhook to hold them.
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
 * Whether a CFn `Source` block reports build status to the source provider,
 * the one case where CodeBuild accepts `BuildBatchConfig.BatchReportMode`
 * (go-to-k/cdkd#7729). The value may arrive as the string `"true"`.
 *
 * PRIMARY source only: a direct `CreateProject` (us-east-1) with a NO_SOURCE
 * or CODECOMMIT primary and a GITHUB `SecondarySources` entry reporting build
 * status was refused with the same "Cannot override batch report mode when
 * 'Report build statuses to source provider ...' is not selected", while the
 * same project without the mode was created.
 *
 * Source TYPE is not consulted. Only GITHUB was measured (CloudFormation kept
 * the mode with `ReportBuildStatus: true`); GITHUB_ENTERPRISE, BITBUCKET and
 * GITLAB(_SELF_MANAGED) need accounts this repo cannot measure with. They are
 * treated alike on the basis of AWS's refusal text, which names the
 * report-build-status setting and no source type.
 */
export function sourceReportsBuildStatus(source: unknown): boolean {
  if (!isPlainObject(source)) return false;
  return coerceCfnBoolean(source['ReportBuildStatus']) === true;
}

/**
 * Drop `BuildBatchConfig.BatchReportMode` from a baseline whose primary
 * `Source` does not report build status (go-to-k/cdkd#7729). `mapProperties`
 * never sends it there, as CloudFormation does not, so the live project never
 * holds it, and a template baseline that declares it would read as drifted on
 * every run. Dropping it from the baseline changes nothing `drift --revert`
 * sends, since the mapper omits it either way. Returns the input by identity
 * when nothing applies.
 */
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
