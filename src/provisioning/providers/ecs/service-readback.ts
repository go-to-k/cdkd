/**
 * `AWS::ECS::Service` drift read-back of the members `DescribeServices`
 * returns only per deployment, or only on the service revision
 * (go-to-k/cdkd#8510).
 *
 * MEASURED (us-east-1, 2026-12-17, one Fargate service at `desiredCount: 0`
 * with Service Connect on an HTTP namespace and a managed EBS volume):
 *
 * - The PRIMARY deployment carries `serviceConnectConfiguration` and
 *   `volumeConfigurations` (and, per the SDK model, `vpcLatticeConfigurations`)
 *   as the last `CreateService` / `UpdateService` set them. A Service Connect
 *   disabled by `{enabled: false}` reads ABSENT there. ECS fills an omitted
 *   `services[].discoveryName` (the port name), `clientAliases[].dnsName`
 *   (`<discoveryName>.<namespace name>`), `namespace` (the cluster default's
 *   ARN) and `managedEBSVolume.filesystemType` (`xfs`); a declared namespace
 *   name or ARN reads back as sent.
 * - Only the service REVISION (`DescribeServiceRevisions`) carries
 *   `monitoring` (`{metricConfigurations: []}` once cleared) and
 *   `gatewayConnectors` (echoed as sent, the `ecs-service-gateway-connectors`
 *   integ). The PRIMARY deployment `ecs-svc/<n>` is revision `.../<n>` among
 *   `currentServiceRevisions`, which lists two during a rollout.
 * - `roleArn` holds the AWSServiceRoleForECS ARN when no role was set.
 *
 * go-to-k/cdkd#8545 (us-east-1, 2026-12-17, a Fargate service at
 * `desiredCount: 0` created with none of the three, in a cluster with a
 * Service Connect default namespace): the PRIMARY deployment holds none of
 * them; set out of band each is there as sent (plus the fills above); an
 * `UpdateService` with `{enabled: false}` / `[]` (a configured-at-launch
 * volume's with the task definition that has none) leaves it absent again.
 */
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

/** Read from the PRIMARY deployment whenever there is one (no extra call). */
export const SERVICE_DEPLOYMENT_KEYS: readonly string[] = [
  'ServiceConnectConfiguration',
  'VolumeConfigurations',
  'VpcLatticeConfigurations',
];

/** Read from the service revision, and only when the template declares them. */
export const SERVICE_REVISION_KEYS: readonly string[] = ['Monitoring', 'GatewayConnectors'];

/** Compared only where the template declares them (`getDriftUnknownPaths` skips the rest). */
export const SERVICE_DECLARED_ONLY_KEYS: readonly string[] = [...SERVICE_REVISION_KEYS, 'Role'];

/** The members drift projects onto the template's declaration. */
const SERVICE_PROJECTED_KEYS: readonly string[] = [
  ...SERVICE_DEPLOYMENT_KEYS,
  ...SERVICE_DECLARED_ONLY_KEYS,
];

/** `LogConfiguration.Options` is a free-form driver option map, copied verbatim. */
const SC_PRESERVE_KEYS_CAMEL: ReadonlySet<string> = new Set(['options']);

const NAMESPACE_ARN = /^arn:aws[a-z-]*:servicediscovery:[^:]*:[^:]*:namespace\/\S+$/;

/**
 * The members ECS fills where the template omits them (measured): a managed
 * EBS volume's file system type, and a Service Connect namespace taken from
 * the cluster default (always an ARN). `DiscoveryName` / `DnsName` depend on
 * a sibling, so {@link withoutServiceConnectFills} drops them.
 */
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

/**
 * The service's PRIMARY deployment: the one AWS reports `PRIMARY`; when none
 * does, the one deployment AWS does not report as an older `ACTIVE`, a
 * superseded `DRAINING` or a finished `INACTIVE` one (an absent status
 * included, go-to-k/cdkd#7462). `undefined` when there is not exactly one, as
 * under a CODE_DEPLOY or EXTERNAL controller (task sets, no deployments).
 *
 * go-to-k/cdkd#8554 (measured us-east-1, 2026-12-18): a deployment superseded
 * before it finished reads `DRAINING` beside the new `PRIMARY` (and its
 * revision stays among `currentServiceRevisions`), which the exclusion rule
 * alone counted as a second primary: no deployment member or revision was
 * read until the rollout settled.
 */
export function primaryDeploymentOf(
  deployments: readonly DeploymentLike[] | undefined
): DeploymentLike | undefined {
  // `!readUnlessReported(status, 'PRIMARY')`: AWS reports it PRIMARY.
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
 * The PRIMARY deployment's Service Connect, volume and VPC Lattice
 * configurations in CFn shape. One the deployment holds none of (a disabled
 * Service Connect reads absent, measured) reads as cleared (`{Enabled: false}`
 * / `[]`) where `properties` (the template) declares it, and is LEFT OUT
 * otherwise (go-to-k/cdkd#8545): the provider's read-back keys
 * ({@link serviceReadbackKeys}) need a key absent while unset, so a capture
 * lists it and drift compares it once set out of band.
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

/**
 * go-to-k/cdkd#8545: the `AWS::ECS::Service` read-back keys a capture of
 * `observed` may list unset: `serviceKeys`, plus {@link SERVICE_DEPLOYMENT_KEYS}
 * unless `observed` names a controller with no PRIMARY deployment (CODE_DEPLOY
 * or EXTERNAL run task sets, which the read does not read these from: such a
 * read could not have seen them). Drift passes no `observed`.
 */
export function serviceReadbackKeys(
  serviceKeys: readonly string[],
  observed?: Readonly<Bag>
): readonly string[] {
  const controller = observed?.['DeploymentController'];
  const type = isBag(controller) ? controller['Type'] : undefined;
  if (observed !== undefined && type !== undefined && type !== 'ECS') return serviceKeys;
  return [...serviceKeys, ...SERVICE_DEPLOYMENT_KEYS];
}

/** The spellings an undeclared deployment key held in a baseline captured while it was unset. */
function isClearedSpelling(key: string, value: unknown): boolean {
  if (key === 'ServiceConnectConfiguration') {
    return isBag(value) && Object.keys(value).length === 1 && value['Enabled'] === false;
  }
  return Array.isArray(value) && value.length === 0;
}

/** The not-read warnings already printed in this process (one per service and cause). */
const warnedNotRead = new Set<string>();

/** Test hook: forget the not-read warnings printed so far. */
export function resetNotReadWarnings(): void {
  warnedNotRead.clear();
  keptRemovalReads.clear();
}

/** Whether `properties` declares `key` (`[]` / `{}` included: a declared clear is compared). */
export function declaresKey(properties: Bag | undefined, key: string): boolean {
  return properties?.[key] != null;
}

/**
 * go-to-k/cdkd#8554: whether this read also reads the revision members the
 * template does not declare. Only a read against a recorded drift baseline
 * does (`context.driftBaseline`: `cdkd drift`, its `--revert`, `state
 * refresh-observed`, `import`), never one right after cdkd's own write
 * (`afterOwnWrite`: the deploy's captures and the rollback replay's refresh)
 * nor any other deploy-time read, which pass no drift baseline. So `deploy`
 * makes no extra call; the EMR policies' rule (#8556).
 */
export function readsUndeclaredRevision(context: ReadCurrentStateContext | undefined): boolean {
  return context?.driftBaseline !== undefined && context.afterOwnWrite !== true;
}

/**
 * go-to-k/cdkd#8554: services whose last update dropped a declared
 * `GatewayConnectors`, by service ARN. The deploy keeps the live connector
 * (#5634), so the capture right after that one update reads the revision for
 * it (one call, on that transition only) instead of carrying a recorded value
 * that a connector deleted out of band would have made stale.
 */
const keptRemovalReads = new Set<string>();

/** Mark `serviceArn`'s next own-write capture to read its kept connector. */
export function markKeptRemovalRead(serviceArn: string): void {
  keptRemovalReads.add(serviceArn);
}

/** go-to-k/cdkd#8554: the revision members a record's template does not declare. */
export function undeclaredRevisionKeys(properties: Bag | undefined): string[] {
  return SERVICE_REVISION_KEYS.filter((key) => !declaresKey(properties, key));
}

/**
 * `Monitoring` / `GatewayConnectors` as the PRIMARY deployment's service
 * revision holds them, read with one `DescribeServiceRevisions` call only when
 * the template declares either, or on a drift-path read
 * ({@link readsUndeclaredRevision}, go-to-k/cdkd#8554); no call otherwise.
 * A declared member reads as held (cleared: `{MetricConfigurations: []}` /
 * `[]`); an undeclared one only while set (measured: a service created with
 * none reads neither; `{metricConfigurations: []}` once cleared). A revision
 * that cannot be found or read leaves a declared member out (uncompared on
 * that read, `canonicalizeDriftPair`) and an undeclared one at the drift
 * baseline's value, with a warning naming the cause.
 */
export async function readDeclaredRevisionConfigs(
  this: ECSProvider,
  serviceName: string,
  /** The service's identity across clusters and regions (its ARN), for the once-per-run warning. */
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
  const notRead = (cause: string): Bag => {
    // Once per service and cause in a run: the deploy-time capture and drift
    // both read it.
    const once = JSON.stringify([serviceKey, keys, cause]);
    if (!warnedNotRead.has(once)) {
      warnedNotRead.add(once);
      this.logger.warn(
        safeMsg`ECS service ${serviceName}: ${keys.join(', ')} not read (${cause}).`
      );
    }
    const kept: Bag = {};
    for (const key of undeclared) {
      const recorded = context?.driftBaseline?.[key];
      if (recorded !== undefined) kept[key] = structuredClone(recorded);
    }
    return kept;
  };
  // The PRIMARY deployment's revision; with none to match (no PRIMARY
  // deployment, as under a CODE_DEPLOY or EXTERNAL controller), the service's
  // only current revision, when it has exactly one.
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
    return notRead("no current service revision is the primary deployment's, nor the only one");
  }
  let revision: { monitoring?: unknown; gatewayConnectors?: unknown[] | undefined } | undefined;
  try {
    const resp = await this.getClient().send(
      new DescribeServiceRevisionsCommand({ serviceRevisionArns: [revisionArn] })
    );
    revision = resp.serviceRevisions?.find((r) => r.serviceRevisionArn === revisionArn);
  } catch (err) {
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
 * Whether two `Role` values name one IAM role: equal, or a role name (with or
 * without its path) and an ARN ending in it. IAM role names are unique in an
 * account whatever the path, so the last segment identifies the role.
 */
export function sameServiceRole(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return isDeepStrictEqual(a, b);
  if (a === b) return true;
  const aArn = a.startsWith('arn:');
  const bArn = b.startsWith('arn:');
  if ((aArn && !a.includes(':role/')) || (bArn && !b.includes(':role/'))) return false;
  // Two ARNs: one account (field 4), and one role name whatever the paths.
  if (aArn && bArn && a.split(':')[4] !== b.split(':')[4]) return false;
  const last = (v: string): string => v.slice(v.lastIndexOf('/') + 1);
  return last(a) !== '' && last(a) === last(b);
}

/**
 * The read `Role` for a template that declares one: the declared spelling
 * when `roleArn` names the same role, else the ARN, so a different role is
 * reported. `undefined` (not read) when nothing is declared.
 */
export function roleReadback(roleArn: string | undefined, declared: unknown): string | undefined {
  if (typeof declared !== 'string' || declared === '' || roleArn === undefined) return undefined;
  return sameServiceRole(roleArn, declared) ? declared : roleArn;
}

/**
 * `value` (a `ServiceConnectConfiguration`) without the `Services[].DiscoveryName`
 * and `ClientAliases[].DnsName` ECS filled where `declared` omits them: a
 * discovery name equal to the port name, and a DNS name of
 * `<discovery name>.<namespace name>` (any namespace when it is declared as an
 * ARN or not at all, whose name the read does not give). Lists pair by
 * position, as the projection does. Returns `value` itself when nothing is
 * dropped.
 */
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

/**
 * The `AWS::ECS::Service` drift pair with each member above the template
 * declares projected onto that declaration (`projectDeclaredDriftPair`): the
 * members ECS fills are dropped where the template omits them, a baseline
 * captured before this read returned them takes the declared value, and a
 * member this read could not answer (no PRIMARY deployment, a failed revision
 * read) is not compared on that read. An undeclared deployment member a
 * baseline captured as cleared (`{Enabled: false}` / `[]`, the read before
 * go-to-k/cdkd#8545) that the read now leaves out as unset takes that
 * spelling on the AWS side: both say unset.
 */
export function canonicalizeServiceDriftPair(
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): { baseline: Bag; aws: Bag } {
  let read = aws;
  // Only the `{Enabled: false}` fill decides anything: an undeclared `[]`
  // baseline is skipped as captured empty (#1498) either way.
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
    // A disabled Service Connect reads `{Enabled: false}` alone (measured):
    // a declared disabled one compares on `Enabled` only.
    // A template may spell the flag as a string in any case (CFn accepts it).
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
