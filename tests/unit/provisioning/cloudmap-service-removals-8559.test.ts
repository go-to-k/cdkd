/**
 * go-to-k/cdkd#8559: AWS fixed CloudFormation's `AWS::ServiceDiscovery::Service`
 * handler on 2026-12-10. Re-measured in us-east-1: a removed `Description` or
 * `HealthCheckConfig` is cleared through both CloudFormation and Cloud Control,
 * and a removed `DnsConfig` fails in both. The plan check refuses that last
 * removal on the Cloud Control route (the SDK provider refuses it in its own
 * update, before any call: servicediscovery-provider.test.ts); the others go
 * through.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  CC_TOP_LEVEL_REMOVALS,
  findCcTopLevelRemovalRefusals,
  renderCcTopLevelRemovalRefusal,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { keptRemovalWarning } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::ServiceDiscovery::Service';
const RECORDED = {
  Name: 'svc',
  NamespaceId: 'ns-1',
  Description: 'd',
  DnsConfig: { RoutingPolicy: 'MULTIVALUE', DnsRecords: [{ Type: 'A', TTL: 60 }] },
  HealthCheckConfig: { Type: 'HTTP', ResourcePath: '/', FailureThreshold: 2 },
};

function refusalsFor(removed: (keyof typeof RECORDED)[], routesToCloudControl: boolean) {
  const change = {
    logicalId: 'Svc',
    resourceType: TYPE,
    changeType: 'UPDATE',
    propertyChanges: removed.map((path) => ({ path, oldValue: RECORDED[path], newValue: undefined })),
  } as unknown as ResourceChange;
  const record = {
    physicalId: 'srv-1',
    resourceType: TYPE,
    provisionedBy: routesToCloudControl ? 'cc-api' : 'sdk',
    properties: structuredClone(RECORDED),
  } as unknown as ResourceState;
  return findCcTopLevelRemovalRefusals({
    changes: new Map([['Svc', change]]),
    stateResources: { Svc: record },
    routesToCloudControl: () => routesToCloudControl,
  });
}

describe('Cloud Map Service top-level removals (#8559)', () => {
  it('records Description and HealthCheckConfig as reset and DnsConfig as refused', () => {
    const rows = CC_TOP_LEVEL_REMOVALS.get(TYPE)!;
    expect(rows['Description']?.verdict).toBe('reset');
    expect(rows['HealthCheckConfig']?.verdict).toBe('reset');
    expect(rows['DnsConfig']?.verdict).toBe('refuse-cfn-fails');
    for (const key of ['Description', 'DnsConfig', 'HealthCheckConfig']) {
      expect(rows[key]?.evidence).toBe('#8559');
    }
  });

  for (const viaCloudControl of [true, false]) {
    const route = viaCloudControl ? 'Cloud Control' : 'SDK';

    it.each([[['Description']], [['HealthCheckConfig']], [['Description', 'HealthCheckConfig']]] as const)(
      `${route} route: removing %j is not refused`,
      (removed) => {
        expect(refusalsFor([...removed], viaCloudControl)).toEqual([]);
      }
    );

    if (!viaCloudControl) {
      it('SDK route: removing DnsConfig is left to the provider', () => {
        expect(refusalsFor(['DnsConfig'], false)).toEqual([]);
      });
      continue;
    }

    it(`${route} route: removing DnsConfig is refused before any call, naming the way out`, () => {
      const refusals = refusalsFor(['DnsConfig'], viaCloudControl);
      expect(refusals.map((r) => r.property)).toEqual(['DnsConfig']);
      const text = renderCcTopLevelRemovalRefusal(refusals, 'Stack');
      expect(text).toContain(
        'Svc (AWS::ServiceDiscovery::Service): DnsConfig is removed from the template, but Cloud Map cannot take the DNS configuration away from an existing DNS service.'
      );
      expect(text).toContain('Instead: keep DnsConfig in the template, or replace the service');
    });
  }
});

// A Cloud Control rollback that keeps a refused removal names that property's
// own refusal; only a row conditioned on its siblings names them all.
describe('the rollback keep warning names the refusal of the row it keeps (#8559)', () => {
  it.each([
    [TYPE, 'DnsConfig'],
    ['AWS::ApiGateway::Method', 'AuthorizationType'],
    ['AWS::WAFv2::WebACL', 'DefaultAction'],
  ])('%s %s', (type, key) => {
    const text = keptRemovalWarning('R', type, key);
    expect(text).toContain(`so a Cloud Control deploy of a template without ${key} is refused.`);
    expect(text).not.toContain('omits all mutable settings');
  });

  it('the EventBridge archive row still names its mutable settings', () => {
    expect(keptRemovalWarning('R', 'AWS::Events::Archive', 'Description')).toContain(
      'Cloud Control deploys are refused if the template omits all mutable settings'
    );
  });
});
