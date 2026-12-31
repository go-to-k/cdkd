import { expect, vi } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';

/** A Classic ELB as measured on AWS (go-to-k/cdkd#9867), and the routes that store its baseline. */

export type Bag = Record<string, unknown>;
export type Records = Record<string, ResourceState>;
export const ELB = 'AWS::ElasticLoadBalancing::LoadBalancer';
export const DEFAULT = 'ELBSecurityPolicy-2016-08';
const ID = 'Lb';
const NAME = 'lb-1';
const LB = 'LBCookieStickinessPolicyType';
const APP = 'AppCookieStickinessPolicyType';
const SSL = 'SSLNegotiationPolicyType';
type Logger = Record<'debug' | 'info' | 'warn' | 'error', (message: string) => void>;
export const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

interface Policy {
  type: string;
  value: string;
}
export interface Live {
  policies: Map<string, Policy>;
  listeners: Map<string, { protocol: string; names: string[] }>;
}

const ATTRIBUTE: Record<string, string> = {
  [LB]: 'CookieExpirationPeriod',
  [APP]: 'CookieName',
  [SSL]: 'Reference-Security-Policy',
  ProxyProtocolPolicyType: 'ProxyProtocol',
};
const policy = (type: string, value: string) => (name: string, ports?: string[], own = value): Bag => ({
  PolicyName: name,
  PolicyType: type,
  Attributes: [{ Name: ATTRIBUTE[type], Value: own }],
  ...(ports && { LoadBalancerPorts: ports }),
});
export const sticky = policy(LB, '60');
export const app = policy(APP, 'c');
export const ssl = policy(SSL, 'ELBSecurityPolicy-TLS-1-2-2017-01');
export const PP: Bag = { ...policy('ProxyProtocolPolicyType', 'true')('pp'), InstancePorts: ['80'] };
export const http = (port = '80', names?: string[]): Bag => ({
  LoadBalancerPort: port, InstancePort: port, Protocol: 'HTTP', ...(names && { PolicyNames: names }),
});
export const https = (names?: string[]): Bag => ({
  LoadBalancerPort: '443', InstancePort: '80', Protocol: 'HTTPS', InstanceProtocol: 'HTTP',
  SSLCertificateId: 'cert', ...(names && { PolicyNames: names }),
});

const list = (value: unknown): Bag[] => (value ?? []) as Bag[];
const names = (value: unknown): string[] => (value ?? []) as string[];

export function defined(template: Bag): Map<string, Policy> {
  const out = new Map<string, Policy>();
  for (const one of list(template['Policies'])) {
    out.set(String(one['PolicyName']), { type: String(one['PolicyType']), value: String(list(one['Attributes'])[0]!['Value']) });
  }
  for (const [key, type] of [['LBCookieStickinessPolicy', LB], ['AppCookieStickinessPolicy', APP]] as const) {
    for (const one of list(template[key])) out.set(String(one['PolicyName']), { type, value: String(one[ATTRIBUTE[type]!]) });
  }
  return out;
}

/** What the template attaches to a port, by either property. */
export function wantedAt(template: Bag, port: string): Set<string> {
  return new Set([
    ...list(template['Policies']).filter((one) => names(one['LoadBalancerPorts']).includes(port)).map((one) => String(one['PolicyName'])),
    ...list(template['Listeners']).filter((one) => one['LoadBalancerPort'] === port).flatMap((one) => names(one['PolicyNames'])),
  ]);
}

const ownAt = (template: Bag, port: string): string =>
  JSON.stringify(list(template['Listeners']).find((one) => one['LoadBalancerPort'] === port)?.['PolicyNames']);

export function attach(live: Live, port: string, name: string): void {
  const at = live.listeners.get(port)!;
  const type = live.policies.get(name)!.type;
  at.names = [...at.names.filter((other) => live.policies.get(other)?.type !== type), name];
}

function settleDefaults(live: Live): void {
  for (const at of live.listeners.values()) {
    at.names = at.names.filter((name) => live.policies.has(name));
    if (!['HTTPS', 'SSL'].includes(at.protocol)) continue;
    live.policies.set(DEFAULT, live.policies.get(DEFAULT) ?? { type: SSL, value: DEFAULT });
    if (!at.names.some((name) => live.policies.get(name)!.type === SSL)) at.names.push(DEFAULT);
  }
}

export function detach(live: Live, port: string, name: string): void {
  const at = live.listeners.get(port)!;
  at.names = at.names.filter((one) => one !== name);
  settleDefaults(live);
}

/** An update from `before` to `after`: it sends what differs and leaves the rest as AWS holds it. */
export function apply(was: Live | undefined, before: Bag, after: Bag): Live {
  const live: Live = structuredClone(was ?? { policies: new Map(), listeners: new Map() });
  const [old, now] = [defined(before), defined(after)];
  for (const name of old.keys()) if (!now.has(name)) live.policies.delete(name);
  for (const [name, one] of now) {
    const had = old.get(name);
    const isSent = had?.value !== one.value || had.type !== one.type;
    if (isSent) live.policies.set(name, one);
  }
  const ports = new Map(list(after['Listeners']).map((one) => [String(one['LoadBalancerPort']), String(one['Protocol'])]));
  for (const port of [...live.listeners.keys()]) if (!ports.has(port)) live.listeners.delete(port);
  for (const [port, protocol] of ports) {
    const isNew = !live.listeners.has(port);
    if (isNew) live.listeners.set(port, { protocol, names: [] });
    // A changed name list is sent whole.
    const isWhole = ownAt(before, port) !== ownAt(after, port);
    if (isWhole) live.listeners.get(port)!.names = [];
    const [from, to] = [wantedAt(before, port), wantedAt(after, port)];
    for (const name of from) if (!to.has(name)) live.listeners.get(port)!.names = live.listeners.get(port)!.names.filter((one) => one !== name);
    for (const name of to) {
      if (from.has(name) && !isNew && !isWhole) continue;
      if (!live.policies.has(name)) live.policies.set(name, now.get(name)!);
      attach(live, port, name);
    }
  }
  settleDefaults(live);
  return live;
}

/** As Cloud Control reads it: no port list, and a cookie policy under its own key. */
export function read(live: Live): Bag {
  const of = (type: string): Bag[] =>
    [...live.policies].filter(([, one]) => one.type === type).map(([name, one]) => ({ PolicyName: name, [ATTRIBUTE[type]!]: one.value }));
  return {
    LoadBalancerName: NAME,
    Listeners: [...live.listeners].reverse().map(([port, one]) => ({
      LoadBalancerPort: port, InstancePort: port === '443' ? '80' : port, Protocol: one.protocol, InstanceProtocol: 'HTTP',
      PolicyNames: [...one.names], ...(port === '443' && { SSLCertificateId: 'cert' }),
    })),
    Policies: [...live.policies].filter(([, one]) => one.type !== LB && one.type !== APP).map(([name, one]) => ({
      PolicyName: name, PolicyType: one.type, InstancePorts: [], LoadBalancerPorts: [],
      Attributes: [{ Name: ATTRIBUTE[one.type], Value: one.value }],
    })),
    LBCookieStickinessPolicy: of(LB),
    AppCookieStickinessPolicy: of(APP),
  };
}

export const providerOf = (live: Bag) =>
  Object.assign(new CloudControlProvider(), { readCurrentState: vi.fn(async () => structuredClone(live)) });

export const record = (properties: Bag, observedProperties?: Bag): Records => ({
  [ID]: {
    physicalId: NAME, resourceType: ELB, properties, attributes: {}, dependencies: [], provisionedBy: 'cc-api',
    ...(observedProperties && { observedProperties }),
  } as ResourceState,
});

const captureOf = (provider: unknown): ObservedCapture =>
  new ObservedCapture({
    logger,
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    usedSecret: () => false,
  });

const kickOff = (capture: ObservedCapture, provider: unknown, properties: Bag): void =>
  capture.kickOffObservedCapture(
    provider as never, ID, NAME, ELB, properties, { afterOwnWrite: true }, undefined, undefined, { sent: [], inPlace: true }
  );

export async function deploy(state: Records, properties: Bag, live: Bag): Promise<Records> {
  const provider = providerOf(live);
  const capture = captureOf(provider);
  const { observedProperties: _was, ...rest } = structuredClone(state[ID]!);
  const now: Records = { [ID]: { ...rest, properties } };
  kickOff(capture, provider, properties);
  await capture.drainObservedCaptures(now, structuredClone(state));
  expect(provider.readCurrentState).toHaveBeenCalledTimes(1);
  return now;
}

/** A deploy to `attempted` failed after its update; `killed` leaves no journal. The next one sends `properties`. */
export async function converge(state: Records, attempted: Bag, properties: Bag, live: Bag, killed = false): Promise<Records> {
  const provider = providerOf(live);
  const capture = captureOf(provider);
  const { observedProperties: _was, ...rest } = structuredClone(state[ID]!);
  const failed: Records = { [ID]: { ...rest, properties: attempted, observedCaptureMissed: true } as ResourceState };
  const segment: RollbackJournalSegment = {
    timestamp: 1, runId: 'one', reason: 'no-rollback-failure', initialDeploy: false,
    operations: [{ logicalId: ID, changeType: 'UPDATE', resourceType: ELB, physicalId: NAME, previousState: structuredClone(state[ID]!), properties: attempted }],
  };
  const now = structuredClone(failed);
  capture.kickOffAutoRefreshObservedProperties(now, { stackInstanceId: 'i' } as never, killed ? [] : [segment], async function* () {
    if (killed) yield structuredClone({ stackInstanceId: 'i', resources: state }) as never;
  });
  const isUpdated = JSON.stringify(attempted) !== JSON.stringify(properties);
  const next: Records = isUpdated ? { [ID]: { ...now[ID]!, properties } } : now;
  if (isUpdated) kickOff(capture, provider, properties);
  await capture.drainObservedCaptures(next, structuredClone(failed));
  return next;
}

/** `live` undefined: the read after the revert fails. */
export async function rollBack(state: Records, forward: Bag, live: Bag | undefined, forwardSnapshot?: Bag): Promise<Records> {
  const restored = structuredClone(state[ID]!);
  const provider = providerOf(live ?? {});
  if (live === undefined) provider.readCurrentState.mockRejectedValue(new Error('unread'));
  const next = await withRefreshedObservedBaseline(restored, {
    provider: provider as never,
    op: { logicalId: ID, resourceType: ELB, properties: forward },
    desiredProps: restored.properties,
    restored,
    stateResources: { [ID]: { ...restored, properties: forward, ...(forwardSnapshot && { observedProperties: forwardSnapshot }) } },
    secrets: new Map(),
    noEcho: { substituted: [] },
    mask: (text) => text,
    logger,
    inScope: (fn) => fn(),
    capture: true,
    publicTokens: new Set(),
  });
  return { [ID]: next };
}

export async function driftOf(state: Records, live: Bag): Promise<string[]> {
  const resource = state[ID]!;
  const changes = await computeDriftChanges({
    resource,
    logicalId: ID,
    provider: providerOf(live) as never,
    comparisonBaseline: resource.observedProperties!,
    aws: structuredClone(live),
    resolvePrincipalUniqueId: async () => undefined,
  });
  return [...new Set(changes.map((change) => change.path.split(/[.[]/)[0]!))].sort();
}

export const baselineOf = (state: Records): Bag => state[ID]!.observedProperties!;
export const recordOf = (state: Records): ResourceState => state[ID]!;
