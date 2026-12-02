/**
 * go-to-k/cdkd#7538: `UpdateContext.removedInThisDeploy` names only the
 * records a deploy deletes as template removals, never a retained one or a
 * record that stays.
 */
import { describe, it, expect } from 'vite-plus/test';
import { deployStackRecordsView } from '../../../src/deployment/stack-records-scope.js';
import { removedReferentsContext } from '../../../src/deployment/deploy-engine/update-in-place/removed-referents.js';
import type { ResourceState } from '../../../src/types/state.js';

const record = (resourceType: string, physicalId: string, extra: Partial<ResourceState> = {}) =>
  ({ resourceType, physicalId, properties: { RestApiId: 'api-1' }, ...extra }) as ResourceState;

describe('removedReferentsContext (go-to-k/cdkd#7538)', () => {
  const before = {
    Cert: record('AWS::ApiGateway::ClientCertificate', 'cert-1'),
    Kept: record('AWS::ApiGateway::ClientCertificate', 'cert-2', { deletionPolicy: 'Retain' }),
    Stays: record('AWS::ApiGateway::ClientCertificate', 'cert-3'),
  };
  const view = deployStackRecordsView({ ...before }, before, new Set(['Cert', 'Kept']));
  const { removedInThisDeploy } = removedReferentsContext(view, before.Stays);

  it('answers the deleted record properties', () => {
    expect(removedInThisDeploy?.('AWS::ApiGateway::ClientCertificate', 'cert-1')).toEqual({
      RestApiId: 'api-1',
    });
  });

  it('answers undefined for a retained removal, a surviving record, another type or id', () => {
    expect(removedInThisDeploy?.('AWS::ApiGateway::ClientCertificate', 'cert-2')).toBeUndefined();
    expect(removedInThisDeploy?.('AWS::ApiGateway::ClientCertificate', 'cert-3')).toBeUndefined();
    expect(removedInThisDeploy?.('AWS::ApiGateway::Deployment', 'cert-1')).toBeUndefined();
    expect(removedInThisDeploy?.('AWS::ApiGateway::ClientCertificate', 'nope')).toBeUndefined();
  });

  it('hands over the updated record observed properties beside it', () => {
    const stage = { ...record('AWS::ApiGateway::Stage', 'live'), observedProperties: { ClientCertificateId: 'cert-1' } } as ResourceState;
    expect(removedReferentsContext(view, stage).recordObservedProperties).toEqual({ ClientCertificateId: 'cert-1' });
  });

  it('sets nothing without a deploy view, or when the deploy removes nothing', () => {
    expect(removedReferentsContext(undefined, before.Stays)).toEqual({});
    expect(
      removedReferentsContext(deployStackRecordsView({ ...before }, before, new Set(['Kept'])), before.Stays)
    ).toEqual({});
  });
});

describe('StackRecordsView.recordObservedDropped (go-to-k/cdkd#7538)', () => {
  it('only drops the key: every value left is the record\'s own, and no bag appears', () => {
    const secretish = { Format: '***' };
    const records: Record<string, ResourceState> = {
      Stage: {
        ...record('AWS::ApiGateway::Stage', 'live'),
        observedProperties: { ClientCertificateId: 'cert-1', AccessLogSetting: secretish },
      } as ResourceState,
      Bare: record('AWS::ApiGateway::Stage', 's2'),
    };
    const view = deployStackRecordsView(records, { ...records }, new Set());
    expect(view.recordObservedDropped?.('Stage', 'ClientCertificateId')).toBe(true);
    expect(records['Stage']!.observedProperties).toEqual({ AccessLogSetting: secretish });
    expect(records['Stage']!.observedProperties!['AccessLogSetting']).toBe(secretish);
    expect(view.recordObservedDropped?.('Bare', 'ClientCertificateId')).toBe(true);
    expect(records['Bare']!.observedProperties).toBeUndefined();
    expect(view.recordObservedDropped?.('Missing', 'ClientCertificateId')).toBe(false);
    expect(Object.keys(records)).toEqual(['Stage', 'Bare']);
  });
});
