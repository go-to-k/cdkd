import { containsDynamicReference, EcsTaskResolutionError } from 'cdk-local/internal';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../types/resource.js';
import { SECRET_MASK } from '../../deployment/secret-redaction.js';
import { secretPhysicalIdSegment } from '../../provisioning/secret-physical-id.js';
import { defineOwnKey } from '../../utils/own-keys.js';
import {
  isSecretCapableGetAtt,
  isSecretValuedAttribute,
  isSensitiveAttributeName,
} from '../../utils/stringify.js';
import { substituteAgainstState, type SubstitutionContext } from '../state-resolver.js';
import { isReadBackAttribute } from '../read-back-marker.js';
import { parseContainerImage } from './image.js';
import { isCrossStackIntrinsic } from './needs.js';
import { pickString, pickStringArray } from './pick.js';
import type {
  ResolvedEcsContainer,
  ResolvedEcsTask,
  EcsImageResolutionContext,
  UnresolvedCommandElement,
} from './types.js';

export function parseContainerDefinition(
  raw: unknown,
  idx: number,
  taskLogicalId: string,
  resources: Record<string, TemplateResource>,
  stack: StackInfo,
  context?: EcsImageResolutionContext
): ResolvedEcsContainer {
  if (!raw || typeof raw !== 'object') {
    throw new EcsTaskResolutionError(
      `Task '${taskLogicalId}' ContainerDefinitions[${idx}] is not an object.`
    );
  }
  const c = raw as Record<string, unknown>;
  const name = pickString(c['Name']);
  if (!name) {
    throw new EcsTaskResolutionError(
      `Task '${taskLogicalId}' ContainerDefinitions[${idx}] has no Name.`
    );
  }

  const image = parseContainerImage(c['Image'], name, taskLogicalId, resources, stack, context);

  const subContext = buildSubstitutionContextFromImageContext(context);
  // An argv element that does not resolve is RECORDED, not dropped: dropping
  // it ran a different command (`--bucket` with no value, go-to-k/cdkd#6271).
  // The CLI refuses the run via `assertEcsTaskCommandsResolved` once the
  // cross-stack post-pass has had its chance at the element.
  const unresolvedCommandElements: UnresolvedCommandElement[] = [];
  const command = resolveArgvArray(c['Command'], 'Command', subContext, unresolvedCommandElements);
  const entryPoint = resolveArgvArray(
    c['EntryPoint'],
    'EntryPoint',
    subContext,
    unresolvedCommandElements
  );
  const workingDirectory = pickString(c['WorkingDirectory']);

  const environment: Record<string, string> = {};
  // Keys whose value is a SecureString SSM-typed parameter (go-to-k/cdkd#6307):
  // plaintext, so the runner passes them value-less (`-e KEY`), off the argv.
  const plaintextEnvKeys: string[] = [];
  const droppedEnvKeys: { key: string; reason: string }[] = [];
  if (Array.isArray(c['Environment'])) {
    for (const entry of c['Environment'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const key = pickString(e['Name']);
      const value = e['Value'];
      if (!key) continue;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        // Own-key define (issue #3515): an env var NAMED `__proto__` becomes
        // a key of this `{}` literal, and a plain assignment would run
        // Object.prototype's setter and drop it silently.
        defineOwnKey(environment, key, String(value));
        continue;
      }
      // Intrinsic-valued entry. With `--from-state` we try to substitute
      // against state + pseudo parameters (closes #291); without it the
      // value is dropped and a warn is surfaced via the task's
      // `warnings` array (matches PR 1 `cdkd local invoke` semantics).
      if (subContext) {
        let sensitive = false;
        const sub = substituteAgainstState(value, {
          ...subContext,
          onSensitiveParameterConsumed: () => {
            sensitive = true;
          },
        });
        if (sub.kind === 'literal') {
          defineOwnKey(environment, key, String(sub.value));
          // A value read from a secret in state (the remedy the argv refusal
          // names) is passed value-less too, or `-e KEY=<secret>` puts it on
          // the argv after all (go-to-k/cdkd#6330).
          if (sensitive || secretAttributeRead(value, subContext.resources) !== undefined) {
            plaintextEnvKeys.push(key);
          }
          continue;
        }
        droppedEnvKeys.push({ key, reason: sub.reason });
      } else {
        droppedEnvKeys.push({
          key,
          reason: NO_STATE_ENV_REASON,
        });
      }
    }
  }

  const secrets: ResolvedEcsContainer['secrets'] = [];
  const droppedSecretKeys: { key: string; reason: string }[] = [];
  if (Array.isArray(c['Secrets'])) {
    for (const entry of c['Secrets'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const sName = pickString(e['Name']);
      const valueFromRaw = e['ValueFrom'];
      if (!sName) continue;
      // Literal string ValueFrom (pre-resolved, or fromSecretCompleteArn).
      if (typeof valueFromRaw === 'string' && valueFromRaw.length > 0) {
        secrets.push({ name: sName, valueFrom: valueFromRaw });
        continue;
      }
      // Intrinsic-valued (`Ref` / `Fn::GetAtt` / `Fn::Join` / `Fn::Sub`).
      // With `--from-state` substitute against deployed state + pseudo
      // parameters; without it, drop the secret and warn — the user's
      // workaround is `fromSecretCompleteArn` (literal ARN at synth time).
      if (subContext) {
        const reason = secretValueFromReason(valueFromRaw, subContext.resources);
        if (reason !== undefined) {
          droppedSecretKeys.push({ key: sName, reason });
          continue;
        }
        const sub = substituteAgainstState(valueFromRaw, subContext);
        if (sub.kind === 'literal' && typeof sub.value === 'string' && sub.value.length > 0) {
          const capable = secretCapableValueFromReason(
            valueFromRaw,
            subContext.resources,
            sub.value
          );
          if (capable !== undefined) {
            droppedSecretKeys.push({ key: sName, reason: capable });
            continue;
          }
          secrets.push({ name: sName, valueFrom: sub.value });
          continue;
        }
        droppedSecretKeys.push({
          key: sName,
          reason: sub.kind === 'literal' ? 'resolved to non-string / empty value' : sub.reason,
        });
      } else {
        droppedSecretKeys.push({
          key: sName,
          reason: NO_STATE_SECRET_REASON,
        });
      }
    }
  }

  const portMappings: ResolvedEcsContainer['portMappings'] = [];
  if (Array.isArray(c['PortMappings'])) {
    for (const entry of c['PortMappings'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const p = entry as Record<string, unknown>;
      const containerPort = typeof p['ContainerPort'] === 'number' ? p['ContainerPort'] : undefined;
      if (containerPort === undefined) continue;
      const hostPort = typeof p['HostPort'] === 'number' ? p['HostPort'] : undefined;
      const protocol = pickString(p['Protocol']) === 'udp' ? 'udp' : 'tcp';
      const pm: ResolvedEcsContainer['portMappings'][number] = { containerPort, protocol };
      if (hostPort !== undefined) pm.hostPort = hostPort;
      const portName = typeof p['Name'] === 'string' ? p['Name'] : undefined;
      if (portName !== undefined) pm.name = portName;
      portMappings.push(pm);
    }
  }

  const mountPoints: ResolvedEcsContainer['mountPoints'] = [];
  if (Array.isArray(c['MountPoints'])) {
    for (const entry of c['MountPoints'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const m = entry as Record<string, unknown>;
      const sourceVolume = pickString(m['SourceVolume']);
      const containerPath = pickString(m['ContainerPath']);
      if (!sourceVolume || !containerPath) continue;
      mountPoints.push({
        sourceVolume,
        containerPath,
        readOnly: m['ReadOnly'] === true,
      });
    }
  }

  const dependsOn: ResolvedEcsContainer['dependsOn'] = [];
  if (Array.isArray(c['DependsOn'])) {
    for (const entry of c['DependsOn'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const d = entry as Record<string, unknown>;
      const containerName = pickString(d['ContainerName']);
      const condition = pickString(d['Condition']);
      if (!containerName || !condition) continue;
      if (
        condition !== 'START' &&
        condition !== 'COMPLETE' &&
        condition !== 'SUCCESS' &&
        condition !== 'HEALTHY'
      ) {
        throw new EcsTaskResolutionError(
          `Container '${name}' has invalid DependsOn condition '${condition}'. ` +
            'Accepted values: START / COMPLETE / SUCCESS / HEALTHY.'
        );
      }
      dependsOn.push({ containerName, condition });
    }
  }

  const links = pickStringArray(c['Links']) ?? [];
  const essential = c['Essential'] === false ? false : true;

  let healthCheck: ResolvedEcsContainer['healthCheck'] | undefined;
  if (c['HealthCheck'] && typeof c['HealthCheck'] === 'object') {
    const h = c['HealthCheck'] as Record<string, unknown>;
    const command2 = resolveArgvArray(
      h['Command'],
      'HealthCheck.Command',
      subContext,
      unresolvedCommandElements
    );
    if (command2 && command2.length > 0) {
      healthCheck = { command: command2 };
      if (typeof h['Interval'] === 'number') healthCheck.interval = h['Interval'];
      if (typeof h['Timeout'] === 'number') healthCheck.timeout = h['Timeout'];
      if (typeof h['Retries'] === 'number') healthCheck.retries = h['Retries'];
      if (typeof h['StartPeriod'] === 'number') healthCheck.startPeriod = h['StartPeriod'];
    }
  }

  const user = pickString(c['User']);
  const privileged = c['Privileged'] === true ? true : undefined;
  const readonlyRootFilesystem = c['ReadonlyRootFilesystem'] === true ? true : undefined;

  const ulimits: ResolvedEcsContainer['ulimits'] = [];
  if (Array.isArray(c['Ulimits'])) {
    for (const entry of c['Ulimits'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const u = entry as Record<string, unknown>;
      const uName = pickString(u['Name']);
      const soft = typeof u['SoftLimit'] === 'number' ? u['SoftLimit'] : undefined;
      const hard = typeof u['HardLimit'] === 'number' ? u['HardLimit'] : undefined;
      if (!uName || soft === undefined || hard === undefined) continue;
      ulimits.push({ name: uName, softLimit: soft, hardLimit: hard });
    }
  }

  const warnings: string[] = [];
  for (const d of droppedEnvKeys) {
    warnings.push(`Environment '${d.key}' dropped: ${d.reason}`);
  }
  for (const d of droppedSecretKeys) {
    warnings.push(`Secret '${d.key}' dropped: ${d.reason}`);
  }

  const out: ResolvedEcsContainer = {
    name,
    image,
    environment,
    secrets,
    portMappings,
    mountPoints,
    dependsOn,
    links,
    essential,
    ulimits,
    warnings,
  };
  if (command !== undefined) out.command = command;
  if (entryPoint !== undefined) out.entryPoint = entryPoint;
  if (workingDirectory !== undefined) out.workingDirectory = workingDirectory;
  if (healthCheck !== undefined) out.healthCheck = healthCheck;
  if (user !== undefined) out.user = user;
  if (privileged !== undefined) out.privileged = privileged;
  if (readonlyRootFilesystem !== undefined) out.readonlyRootFilesystem = readonlyRootFilesystem;
  if (plaintextEnvKeys.length > 0) out.resolvedDynamicReferenceKeys = plaintextEnvKeys;
  if (droppedSecretKeys.length > 0) out.droppedSecretNames = droppedSecretKeys.map((d) => d.key);
  if (unresolvedCommandElements.length > 0) {
    out.unresolvedCommandElements = unresolvedCommandElements;
  }
  return out;
}

/**
 * Resolve a container argv array (`Command` / `EntryPoint` /
 * `HealthCheck.Command`). ECS resolves every element at deploy time, so an
 * intrinsic element is substituted against state as `Environment` is
 * (go-to-k/cdkd#6271). One that cannot be resolved keeps its POSITION as an
 * empty placeholder and is recorded in `unresolved`; the run is refused
 * before any container starts, so the placeholder never reaches docker.
 */
function resolveArgvArray(
  raw: unknown,
  field: UnresolvedCommandElement['field'],
  subContext: SubstitutionContext | undefined,
  unresolved: UnresolvedCommandElement[]
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((element: unknown, index) => {
    if (typeof element === 'string') return element;
    if (typeof element === 'number' || typeof element === 'boolean') return String(element);
    if (!element || typeof element !== 'object' || Array.isArray(element)) {
      unresolved.push({ field, index, reason: 'not a string or an intrinsic' });
      return '';
    }
    if (isCrossStackIntrinsic(element)) {
      // The async post-pass resolves one at any depth (or replaces this
      // reason with its own, a secret read included); the sync substitution
      // cannot (go-to-k/cdk-local#965).
      unresolved.push({ field, index, reason: CROSS_STACK_ARGV_REASON });
      return '';
    }
    if (!subContext) {
      unresolved.push({ field, index, reason: NO_STATE_ARGV_REASON });
      return '';
    }
    const secret = secretAttributeRead(element, subContext.resources);
    if (secret !== undefined) {
      unresolved.push({ field, index, reason: secret });
      return '';
    }
    const sub = substituteAgainstState(element, subContext);
    if (sub.kind !== 'literal') {
      unresolved.push({ field, index, reason: sub.reason });
      return '';
    }
    const arg = argvValue(sub.value);
    if ('value' in arg) return arg.value;
    unresolved.push({ field, index, reason: arg.reason });
    return '';
  });
}

/**
 * Why an argv element must not be resolved because it reads a SECRET from
 * state, or `undefined` when it reads none. State records some secrets in
 * plaintext (`AWS::IAM::AccessKey`'s `SecretAccessKey`, the attributes
 * {@link isSecretValuedAttribute} names) and a `NoEcho` custom resource's
 * attribute as the mask, and some physical ids embed one
 * ({@link secretPhysicalIdSegment}); an argv element lands on the `docker run`
 * command line, positional and unredacted, so each is refused rather than
 * served (go-to-k/cdkd#6271, go-to-k/cdkd#6330).
 */
export function secretAttributeRead(
  element: unknown,
  stateResources: SubstitutionContext['resources']
): string | undefined {
  const hit = secretRead(element, stateResources, { byName: true });
  if (hit === undefined) return undefined;
  if (hit.attribute === undefined) {
    return (
      `references ${hit.logicalId}, whose physical id holds a secret, which cdkd will not put on the docker run command line; ` +
      'pass the value through Environment or Secrets instead'
    );
  }
  return (
    `reads the secret attribute ${hit.logicalId}.${hit.attribute}, which cdkd will not put on the docker run command line; ` +
    'pass the value through Environment or Secrets instead'
  );
}

/** A Secrets Manager secret or SSM parameter ARN, as cdk-local spells it. */
export const SECRET_POINTER_ARN =
  /^arn:aws(?:-[a-z]+)*:(?:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@!-]+(?::[A-Za-z0-9/_+=.@-]*:[A-Za-z0-9/_+=.@-]*:[A-Za-z0-9/_+=.@-]*)?|ssm:[a-z0-9-]+:\d{12}:parameter\/[A-Za-z0-9/_.-]+)$/;

/**
 * The first `Fn::GetAtt` `value` reads whose value came from the
 * `--from-cfn-stack` read-back and is or may be a secret by cdk-local's rule
 * ({@link isSecretCapableGetAtt}), named `LogicalId.Attribute` (never the
 * value), or `undefined` (go-to-k/cdkd#8431). A value cdkd recorded keeps its
 * own provenance checks ({@link secretValueRead}).
 */
export function secretCapableRead(
  value: unknown,
  stateResources: SubstitutionContext['resources']
): string | undefined {
  for (const [logicalId, attribute] of getAttReads(value)) {
    const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
    if (
      isReadBackAttribute(record, attribute) &&
      isSecretCapableGetAtt(record?.resourceType, attribute)
    ) {
      return `${logicalId}.${attribute}`;
    }
  }
  return undefined;
}

/**
 * Why a resolved `Secrets[].ValueFrom` built from a value that is or may be a
 * secret ({@link secretCapableRead}) is not used: only a well-formed Secrets
 * Manager or SSM parameter ARN names a secret rather than holding one, as
 * cdk-local's `sensitiveValueFromReason` rules (go-to-k/cdkd#8431). The value
 * is never quoted.
 */
export function secretCapableValueFromReason(
  valueFrom: unknown,
  stateResources: SubstitutionContext['resources'],
  resolved: string
): string | undefined {
  const read = secretCapableRead(valueFrom, stateResources);
  if (read === undefined || SECRET_POINTER_ARN.test(resolved)) return undefined;
  return (
    `ValueFrom reads ${read}, which is or may be a secret, and did not resolve to a Secrets Manager ` +
    'or SSM parameter ARN, so it is not used (the value is not shown)'
  );
}

/**
 * Why a `Secrets[].ValueFrom` must not be resolved: one reading a secret from
 * state ({@link secretValueRead}) would resolve to that
 * secret, which the secrets resolver then names in its lookup line and its
 * refusal. A `ValueFrom` is a Secrets Manager or SSM parameter ARN, never such
 * a value (go-to-k/cdkd#6330).
 */
export function secretValueFromReason(
  valueFrom: unknown,
  stateResources: SubstitutionContext['resources']
): string | undefined {
  const read = secretValueRead(valueFrom, stateResources);
  if (read === undefined) return undefined;
  return `ValueFrom reads ${read}, which holds a secret rather than naming a Secrets Manager secret or an SSM parameter`;
}

/**
 * The secret read `value` makes from state, named as `LogicalId` or
 * `LogicalId.Attribute` (never the value), or `undefined` when it reads none.
 * For a value that is a NAME or a PATH (a `ValueFrom`, a `Host.SourcePath`)
 * the attribute-name heuristic skips a nested stack's outputs, which its
 * `secretNamedAttributes` governs: CDK's nested-stack secret reaches a
 * `ValueFrom` as `Outputs.<...>Secret<hash>Ref`, an ARN.
 */
export function secretValueRead(
  value: unknown,
  stateResources: SubstitutionContext['resources']
): string | undefined {
  const hit = secretRead(value, stateResources, { byName: false });
  if (hit === undefined) return undefined;
  return hit.attribute === undefined ? hit.logicalId : `${hit.logicalId}.${hit.attribute}`;
}

/**
 * Whether a recorded attribute value may carry `segment`: a string holding it,
 * or a value it cannot be checked in (unrecorded, or an object). A number or
 * boolean cannot.
 */
function mayHoldSegment(stored: unknown, segment: string): boolean {
  if (typeof stored === 'string') return stored.includes(segment);
  return stored === undefined || stored === null || typeof stored === 'object';
}

/**
 * The first read of a secret from state, or `undefined`. An `Fn::GetAtt` (or
 * a dotted `${Id.Attr}`) counts when the attribute's type or name says it is
 * one (the name not for a nested stack's output unless `byName`), it is recorded as the mask, it is a nested stack's output the record
 * names in `secretNamedAttributes` (a child's secret passed up), or the
 * record's physical id embeds a secret ({@link secretPhysicalIdSegment}) and
 * the recorded value may hold it ({@link mayHoldSegment}) (the ApiKey's `Arn`
 * ends in the key). A `Ref` (or a dot-less `${Id}` of `Fn::Sub`) counts when
 * the physical id it resolves to embeds one (go-to-k/cdkd#6330).
 */
function secretRead(
  element: unknown,
  stateResources: SubstitutionContext['resources'],
  options: { byName: boolean }
): { logicalId: string; attribute?: string } | undefined {
  const recordOf = (logicalId: string) =>
    Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
  for (const [logicalId, attribute] of getAttReads(element)) {
    const record = recordOf(logicalId);
    const recorded = record?.attributes;
    const stored = recorded && Object.hasOwn(recorded, attribute) ? recorded[attribute] : undefined;
    const segment = secretPhysicalIdSegment(record?.resourceType, record?.physicalId);
    // cdkd's own record field; cdk-local's `ResourceState` does not declare it.
    const secretNamed = (record as { secretNamedAttributes?: unknown } | undefined)
      ?.secretNamedAttributes;
    if (
      ((options.byName || record?.resourceType !== 'AWS::CloudFormation::Stack') &&
        isSensitiveAttributeName(attribute)) ||
      // A `--from-cfn-stack` read-back value carries no cdkd provenance (mask,
      // `secretNamedAttributes`), so cdk-local's rule judges it: a custom
      // resource attribute or a nested stack output may be a secret too
      // (go-to-k/cdkd#8431). A NAME or PATH (`ValueFrom`, `Host.SourcePath`)
      // applies it through its own check, which accepts a secret's ARN.
      (options.byName &&
        isReadBackAttribute(record, attribute) &&
        isSecretCapableGetAtt(record?.resourceType, attribute)) ||
      isSecretValuedAttribute(record?.resourceType, attribute) ||
      stored === SECRET_MASK ||
      (record?.resourceType === 'AWS::CloudFormation::Stack' &&
        Array.isArray(secretNamed) &&
        secretNamed.includes(attribute)) ||
      (segment !== undefined && mayHoldSegment(stored, segment))
    ) {
      return { logicalId, attribute };
    }
  }
  for (const logicalId of refReads(element)) {
    const record = recordOf(logicalId);
    if (record && secretPhysicalIdSegment(record.resourceType, record.physicalId) !== undefined) {
      return { logicalId };
    }
  }
  return undefined;
}

/**
 * Why an argv element must not go through the cross-stack post-pass because a
 * `Fn::GetAtt` logical ID / attribute name or a `Fn::Sub` template is itself
 * built from an `Fn::ImportValue` / `Fn::GetStackOutput`, or `undefined`.
 * cdk-local substitutes a nested cross-stack value BEFORE the sync pass, so
 * such an element would read whichever same-stack attribute the export names,
 * past {@link secretAttributeRead}, which sees only literal reads.
 * CloudFormation refuses both shapes (go-to-k/cdkd#6270).
 */
export function computedAttributeRead(node: unknown): string | undefined {
  if (node === null || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const r = computedAttributeRead(item);
      if (r !== undefined) return r;
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'Fn::GetAtt' && isCrossStackIntrinsic(value)) {
      return (
        'a Fn::GetAtt whose logical ID or attribute name is a cross-stack reference, ' +
        'which CloudFormation does not accept'
      );
    }
    if (key === 'Fn::Sub') {
      const template = Array.isArray(value) ? value[0] : value;
      if (isCrossStackIntrinsic(template)) {
        return 'a Fn::Sub whose template is a cross-stack reference, which CloudFormation does not accept';
      }
    }
    const r = computedAttributeRead(value);
    if (r !== undefined) return r;
  }
  return undefined;
}

/**
 * Every `[logicalId, attribute]` an intrinsic reads through `Fn::GetAtt`
 * (array or dotted-string form) or a `${LogicalId.Attribute}` placeholder of
 * `Fn::Sub`, at any depth.
 */
function getAttReads(node: unknown, out: [string, string][] = []): [string, string][] {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) getAttReads(item, out);
    return out;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'Fn::GetAtt') {
      if (Array.isArray(value) && typeof value[0] === 'string' && typeof value[1] === 'string') {
        out.push([value[0], value[1]]);
      } else if (typeof value === 'string' && value.includes('.')) {
        const dot = value.indexOf('.');
        out.push([value.slice(0, dot), value.slice(dot + 1)]);
      }
    } else if (key === 'Fn::Sub') {
      const template = Array.isArray(value) ? value[0] : value;
      if (typeof template === 'string') {
        for (const m of template.matchAll(/\$\{([^}!]+)\}/g)) {
          const ref = m[1]!;
          const dot = ref.indexOf('.');
          if (dot > 0 && !ref.startsWith('AWS::'))
            out.push([ref.slice(0, dot), ref.slice(dot + 1)]);
        }
      }
    }
    getAttReads(value, out);
  }
  return out;
}

/**
 * Every logical ID an intrinsic reads through `Ref` or a dot-less `${Id}`
 * placeholder of `Fn::Sub`, at any depth. Pseudo parameters (`AWS::...`),
 * an escaped `${!Literal}` and a name the array form's variable map defines
 * are no reads of a record.
 */
function refReads(node: unknown, out: string[] = []): string[] {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) refReads(item, out);
    return out;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'Ref') {
      if (typeof value === 'string' && !value.startsWith('AWS::')) out.push(value);
    } else if (key === 'Fn::Sub') {
      const template = Array.isArray(value) ? value[0] : value;
      const variables = Array.isArray(value) ? value[1] : undefined;
      const isVariable = (name: string): boolean =>
        variables !== null && typeof variables === 'object' && Object.hasOwn(variables, name);
      if (typeof template === 'string') {
        for (const m of template.matchAll(/\$\{([^}!]+)\}/g)) {
          const ref = m[1]!;
          if (!ref.includes('.') && !ref.startsWith('AWS::') && !isVariable(ref)) out.push(ref);
        }
      }
    }
    refReads(value, out);
  }
  return out;
}

/**
 * The drop reasons when no deployed state was loaded. They name both state
 * flags: the run may already carry one (`--from-cfn-stack`) whose record was
 * missing or not read, so naming `--from-state` alone pointed at the wrong
 * remedy (go-to-k/cdkd#8406).
 */
const NO_STATE_ENV_REASON =
  'intrinsic-valued and no deployed state was loaded: deploy the stack and pass --from-state (cdkd-deployed) or ' +
  '--from-cfn-stack (cdk-deployed) to substitute it against that state';
const NO_STATE_SECRET_REASON =
  'intrinsic-valued ValueFrom and no deployed state was loaded: deploy the stack and pass --from-state ' +
  '(cdkd-deployed) or --from-cfn-stack (cdk-deployed) to resolve the deployed ARN';

const NO_STATE_ARGV_REASON =
  'intrinsic-valued and no deployed state was loaded: deploy the stack and pass --from-state (cdkd-deployed) or ' +
  '--from-cfn-stack (cdk-deployed) to substitute it against that state ' +
  '(Ref, Fn::GetAtt, Fn::Sub, Fn::Join, Fn::Select, Fn::Split and pseudo parameters resolve; Fn::If and Fn::FindInMap do not)';

const CROSS_STACK_ARGV_REASON =
  'a cross-stack reference (Fn::ImportValue / Fn::GetStackOutput): it resolves only from a state source ' +
  '(--from-state / --from-cfn-stack) with the producer stack deployed';

/**
 * The argv string for a substituted value, or why it cannot be one. A
 * `{{resolve:...}}` dynamic reference is refused with the runner's own remedy
 * (`ecs-task-runner.ts`): resolving it would put the secret on the
 * `docker run` argv, and passing the token would run a different command.
 */
export function argvValue(value: unknown): { value: string } | { reason: string } {
  if (typeof value === 'number' || typeof value === 'boolean') return { value: String(value) };
  if (typeof value !== 'string') return { reason: 'resolved to a non-string value' };
  if (value === SECRET_MASK) {
    // A masked value handed across (a producer's NoEcho output recorded as
    // the mask) would run the command with `***` as an argument.
    return { reason: `resolved to the secret mask (${SECRET_MASK}), not the deployed value` };
  }
  if (containsDynamicReference(value)) {
    return {
      reason:
        'resolved to a CloudFormation dynamic reference ({{resolve:...}}), which cdkd resolves only in Environment, ' +
        'because resolving one here would put the secret on the docker run argv; ' +
        'move the value into an Environment variable or a Secrets entry',
    };
  }
  return { value };
}

/**
 * Refuse the run when any container argv element (`Command` / `EntryPoint` /
 * `HealthCheck.Command`) is still unresolved after the sync pass and the
 * cross-stack post-pass: running without it runs a different command than
 * the deployed task (go-to-k/cdkd#6271).
 */
export function assertEcsTaskCommandsResolved(task: ResolvedEcsTask): void {
  const lines: string[] = [];
  for (const container of task.containers) {
    for (const u of container.unresolvedCommandElements ?? []) {
      lines.push(`  - Container '${container.name}' ${u.field}[${u.index}]: ${u.reason}`);
    }
  }
  if (lines.length === 0) return;
  throw new EcsTaskResolutionError(
    `Task '${task.taskDefinitionLogicalId}' has container command elements cdkd could not resolve:\n` +
      `${lines.join('\n')}\n` +
      'cdkd refuses to run the task with these arguments missing, since that runs a different command than the deployed task. ' +
      'Deploy the stack and pass --from-state (cdkd-deployed) or --from-cfn-stack (cdk-deployed) so each element resolves against deployed state.'
  );
}

/**
 * Map the ECS image-resolution context's `stateResources` +
 * `pseudoParameters` into the shape `substituteAgainstState` expects
 * (closes #291). Returns `undefined` when state has not been loaded —
 * the caller falls back to the pre-PR literal-only path.
 */
export function buildSubstitutionContextFromImageContext(
  context: EcsImageResolutionContext | undefined
): SubstitutionContext | undefined {
  if (!context?.stateResources) return undefined;
  const subContext: SubstitutionContext = { resources: context.stateResources };
  if (context.pseudoParameters) {
    subContext.pseudoParameters = { ...context.pseudoParameters };
  }
  // SSM-typed template parameters (go-to-k/cdkd#6307).
  if (context.stateParameters) subContext.parameters = context.stateParameters;
  if (context.stateSensitiveParameters?.length) {
    subContext.sensitiveParameters = new Set(context.stateSensitiveParameters);
  }
  return subContext;
}
