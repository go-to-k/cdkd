import { warnOncePerRun } from '../../../utils/log-warning-sink.js';
import { isTransientReadFailure } from '../../status-read-again.js';
import { noteUnreadKeys } from '../../unread-keys.js';
import { isDeepStrictEqual } from 'node:util';
import { DescribeServiceRevisionsCommand } from '@aws-sdk/client-ecs';
import type { ECSProvider } from '../ecs-provider.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { camelToPascalCaseKeys } from '../agentcore-case-convert.js';
import { projectDeclaredDriftPair, type FilledDefault } from '../../drift-declared-projection.js';
import { isPermissionDenial } from '../../identity-read-denied.js';
import { readUnlessReported } from '../../reported-mode.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { safeMsg } from '../../../utils/display-safe.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const SERVICE_DEPLOYMENT_KEYS: readonly string[] = [
  'ServiceConnectConfiguration',
  'VolumeConfigurations',
  'VpcLatticeConfigurations',
];

export const SERVICE_REVISION_KEYS: readonly string[] = ['Monitoring', 'GatewayConnectors'];

export const SERVICE_DECLARED_ONLY_KEYS: readonly string[] = [...SERVICE_REVISION_KEYS, 'Role'];

const SERVICE_PROJECTED_KEYS: readonly string[] = [
  ...SERVICE_DEPLOYMENT_KEYS,
  ...SERVICE_DECLARED_ONLY_KEYS,
];

const SC_PRESERVE_KEYS_CAMEL: ReadonlySet<string> = new Set(['options']);

const NAMESPACE_ARN = /^arn:aws[a-z-]*:servicediscovery:[^:]*:[^:]*:namespace\/\S+$/;

const SERVICE_FILLED_DEFAULTS: FilledDefault = (key, value) =>
  (key === 'FilesystemType' && (value === 'xfs' || value === 'ntfs')) ||
  (key === 'Namespace' && typeof value === 'string' && NAMESPACE_ARN.test(value));

interface DeploymentLike {
  id?: string | undefined;
  status?: string | undefined;
  serviceConnectConfiguration?: unknown;
  volumeConfigurations?: unknown[] | undefined;
  vpcLatticeConfigurations?: unknown[] | undefined;
}

/** A deployment superseded mid-rollout reads `DRAINING` beside the new `PRIMARY`. */
export function primaryDeploymentOf(
  deployments: readonly DeploymentLike[] | undefined
): DeploymentLike | undefined {
  const reported = (deployments ?? []).filter((d) => !readUnlessReported(d.status, 'PRIMARY'));
  if (reported.length > 0) return reported.length === 1 ? reported[0] : undefined;
  const primaries = (deployments ?? []).filter(
    (d) =>
      readUnlessReported(d.status, 'ACTIVE') &&
      readUnlessReported(d.status, 'DRAINING') &&
      readUnlessReported(d.status, 'INACTIVE')
  );
  return primaries.length === 1 ? primaries[0] : undefined;
}

/**
 * A disabled Service Connect reads absent. Undeclared keys stay absent while unset, so drift sees
 * one set out of band.
 */
export function deploymentConfigsToCfn(primary: DeploymentLike, properties?: Bag): Bag {
  const out: Bag = {};
  const sc = primary.serviceConnectConfiguration;
  if (isBag(sc) && sc['enabled'] !== false) {
    out['ServiceConnectConfiguration'] = camelToPascalCaseKeys(sc, SC_PRESERVE_KEYS_CAMEL);
  } else if (declaresKey(properties, 'ServiceConnectConfiguration')) {
    out['ServiceConnectConfiguration'] = { Enabled: false };
  }
  const lists = [
    ['VolumeConfigurations', primary.volumeConfigurations],
    ['VpcLatticeConfigurations', primary.vpcLatticeConfigurations],
  ] as const;
  for (const [key, list] of lists) {
    if ((list?.length ?? 0) > 0 || declaresKey(properties, key)) {
      out[key] = camelToPascalCaseKeys(list ?? []);
    }
  }
  return out;
}

export function serviceReadbackKeys(
  serviceKeys: readonly string[],
  observed?: Readonly<Bag>
): readonly string[] {
  const controller = observed?.['DeploymentController'];
  const type = isBag(controller) ? controller['Type'] : undefined;
  if (observed !== undefined && type !== undefined && type !== 'ECS') return serviceKeys;
  return [...serviceKeys, ...SERVICE_DEPLOYMENT_KEYS];
}

function isClearedSpelling(key: string, value: unknown): boolean {
  if (key === 'ServiceConnectConfiguration') {
    return isBag(value) && Object.keys(value).length === 1 && value['Enabled'] === false;
  }
  return Array.isArray(value) && value.length === 0;
}

const warnedNotRead = new Set<string>();

export function resetNotReadWarnings(): void {
  warnedNotRead.clear();
  keptRemovalReads.clear();
}

export function declaresKey(properties: Bag | undefined, key: string): boolean {
  return properties?.[key] != null;
}

export function readsUndeclaredRevision(context: ReadCurrentStateContext | undefined): boolean {
  return context?.driftBaseline !== undefined && context.afterOwnWrite !== true;
}

const keptRemovalReads = new Set<string>();

export function markKeptRemovalRead(serviceArn: string): void {
  keptRemovalReads.add(serviceArn);
}

export function undeclaredRevisionKeys(properties: Bag | undefined): string[] {
  return SERVICE_REVISION_KEYS.filter((key) => !declaresKey(properties, key));
}

export async function readDeclaredRevisionConfigs(
  this: ECSProvider,
  serviceName: string,
  serviceKey: string,
  primary: DeploymentLike | undefined,
  currentRevisions: ReadonlyArray<{ arn?: string | undefined }> | undefined,
  properties: Bag | undefined,
  context?: ReadCurrentStateContext
): Promise<Bag> {
  const undeclared = readsUndeclaredRevision(context)
    ? undeclaredRevisionKeys(properties)
    : context?.afterOwnWrite === true &&
        !declaresKey(properties, 'GatewayConnectors') &&
        keptRemovalReads.delete(serviceKey)
      ? ['GatewayConnectors']
      : [];
  const keys = [
    ...SERVICE_REVISION_KEYS.filter((key) => declaresKey(properties, key)),
    ...undeclared,
  ];
  if (keys.length === 0) return {};
  let passing = false;
  const notRead = (cause: string, unread: readonly string[] = keys): Bag => {
    noteUnreadKeys(context, unread);
    const once = JSON.stringify([serviceKey, keys, cause]);
    if (!warnedNotRead.has(once)) {
      warnedNotRead.add(once);
      const message = safeMsg`ECS service ${serviceName}: ${keys.join(', ')} not read (${cause}).`;
      if (passing) this.logger.warn(message);
      else warnOncePerRun(this.logger, message);
    }
    const kept: Bag = {};
    for (const key of undeclared) {
      const recorded = context?.driftBaseline?.[key];
      if (recorded !== undefined) kept[key] = structuredClone(recorded);
    }
    return kept;
  };
  const deploymentId = primary?.id?.split('/').pop();
  const matched = deploymentId
    ? currentRevisions?.find((r) => r.arn?.split('/').pop() === deploymentId)?.arn
    : undefined;
  const revisionArn =
    matched ??
    (primary === undefined && currentRevisions?.length === 1
      ? currentRevisions[0]?.arn
      : undefined);
  if (revisionArn === undefined) {
    // A service without revisions (another deployment controller) has nothing left unread.
    const hasRevisions = (currentRevisions?.length ?? 0) > 0;
    return notRead(
      "no current service revision is the primary deployment's, nor the only one",
      hasRevisions ? keys : keys.filter((key) => !undeclared.includes(key))
    );
  }
  let revision: { monitoring?: unknown; gatewayConnectors?: unknown[] | undefined } | undefined;
  try {
    const resp = await this.getClient().send(
      new DescribeServiceRevisionsCommand({ serviceRevisionArns: [revisionArn] })
    );
    revision = resp.serviceRevisions?.find((r) => r.serviceRevisionArn === revisionArn);
  } catch (err) {
    passing = isTransientReadFailure(err);
    const name = (err as { name?: unknown } | null)?.name;
    const errorClass =
      typeof name === 'string' && /^[A-Za-z0-9]{1,64}$/.test(name) ? name : 'an error';
    const hint = isPermissionDenial(err) ? '; allow ecs:DescribeServiceRevisions' : '';
    return notRead(`${errorClass}${hint}`);
  }
  if (revision === undefined) return notRead('DescribeServiceRevisions returned no revision');
  const out: Bag = {};
  if (keys.includes('Monitoring')) {
    const metrics = isBag(revision.monitoring) ? revision.monitoring['metricConfigurations'] : [];
    if (!undeclared.includes('Monitoring') || (Array.isArray(metrics) && metrics.length > 0)) {
      out['Monitoring'] =
        revision.monitoring != null
          ? camelToPascalCaseKeys(revision.monitoring)
          : { MetricConfigurations: [] };
    }
  }
  if (keys.includes('GatewayConnectors')) {
    const connectors = revision.gatewayConnectors ?? [];
    if (!undeclared.includes('GatewayConnectors') || connectors.length > 0) {
      out['GatewayConnectors'] = camelToPascalCaseKeys(connectors);
    }
  }
  return out;
}

/**
 * IAM role names are unique per account whatever the path, so the last segment identifies the
 * role.
 */
export function sameServiceRole(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return isDeepStrictEqual(a, b);
  if (a === b) return true;
  const aArn = a.startsWith('arn:');
  const bArn = b.startsWith('arn:');
  if ((aArn && !a.includes(':role/')) || (bArn && !b.includes(':role/'))) return false;
  if (aArn && bArn && a.split(':')[4] !== b.split(':')[4]) return false;
  const last = (v: string): string => v.slice(v.lastIndexOf('/') + 1);
  return last(a) !== '' && last(a) === last(b);
}

export function roleReadback(roleArn: string | undefined, declared: unknown): string | undefined {
  if (typeof declared !== 'string' || declared === '' || roleArn === undefined) return undefined;
  return sameServiceRole(roleArn, declared) ? declared : roleArn;
}

export function withoutServiceConnectFills(value: unknown, declared: unknown): unknown {
  if (!isBag(value) || !isBag(declared)) return value;
  const services = value['Services'];
  const declaredServices = declared['Services'];
  if (!Array.isArray(services) || !Array.isArray(declaredServices)) return value;
  const declaredNs = declared['Namespace'];
  const nsName =
    typeof declaredNs === 'string' && !declaredNs.startsWith('arn:') ? declaredNs : undefined;
  let changed = false;
  const next = services.map((service, i) => {
    const want = declaredServices[i];
    if (!isBag(service) || !isBag(want)) return service;
    let out = service;
    const portName = service['PortName'];
    const discovery =
      typeof service['DiscoveryName'] === 'string' ? service['DiscoveryName'] : portName;
    if (!Object.hasOwn(want, 'DiscoveryName') && service['DiscoveryName'] === portName) {
      out = { ...out };
      delete out['DiscoveryName'];
    }
    const aliases = service['ClientAliases'];
    const declaredAliases = want['ClientAliases'];
    if (typeof discovery === 'string' && Array.isArray(aliases) && Array.isArray(declaredAliases)) {
      let aliasChanged = false;
      const nextAliases = aliases.map((alias, j) => {
        const wantAlias = declaredAliases[j];
        if (!isBag(alias) || !isBag(wantAlias) || Object.hasOwn(wantAlias, 'DnsName')) return alias;
        const dns = alias['DnsName'];
        const filled =
          typeof dns === 'string' &&
          (nsName !== undefined
            ? dns === `${discovery}.${nsName}`
            : dns.startsWith(`${discovery}.`) && dns.length > discovery.length + 1);
        if (!filled) return alias;
        aliasChanged = true;
        const { DnsName: _dropped, ...rest } = alias;
        return rest;
      });
      if (aliasChanged) out = { ...out, ClientAliases: nextAliases };
    }
    if (out !== service) changed = true;
    return out;
  });
  return changed ? { ...value, Services: next } : value;
}

export function canonicalizeServiceDriftPair(
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): { baseline: Bag; aws: Bag } {
  let read = aws;
  for (const key of SERVICE_DEPLOYMENT_KEYS) {
    if (declaresKey(properties, key) || Object.hasOwn(read, key)) continue;
    if (Object.hasOwn(baseline, key) && isClearedSpelling(key, baseline[key])) {
      read = { ...read, [key]: baseline[key] };
    }
  }
  const pair = projectDeclaredDriftPair(
    SERVICE_PROJECTED_KEYS,
    baseline,
    read,
    properties,
    SERVICE_FILLED_DEFAULTS,
    true
  );
  const declared = properties?.['ServiceConnectConfiguration'];
  if (!isBag(declared)) return pair;
  const strip = (bag: Bag): Bag => {
    if (!Object.hasOwn(bag, 'ServiceConnectConfiguration')) return bag;
    const value = bag['ServiceConnectConfiguration'];
    if (
      coerceCfnBoolean(declared['Enabled']) === false &&
      isBag(value) &&
      coerceCfnBoolean(value['Enabled']) === false
    ) {
      return Object.keys(value).length === 1 && value['Enabled'] === false
        ? bag
        : { ...bag, ServiceConnectConfiguration: { Enabled: false } };
    }
    const sc = withoutServiceConnectFills(value, declared);
    return sc === bag['ServiceConnectConfiguration']
      ? bag
      : { ...bag, ServiceConnectConfiguration: sc };
  };
  return { baseline: strip(pair.baseline), aws: strip(pair.aws) };
}
