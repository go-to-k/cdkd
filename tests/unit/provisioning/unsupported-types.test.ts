import { describe, it, expect } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  NON_PROVISIONABLE_TYPES,
  SDK_PROVIDER_NON_PROVISIONABLE_TYPES,
  hasNoCloudControlHandlers,
  isNonProvisionable,
  KEPT_DESPITE_CC_HANDLERS,
  NO_CC_HANDLERS_REASON,
  CC_REFUSES_REASON,
  closedCloudControlRouteReason,
  unsupportedTypeIssueUrl,
} from '../../../src/provisioning/unsupported-types.js';

describe('unsupported-types helpers', () => {
  it('NON_PROVISIONABLE_TYPES is non-empty and contains known tier3 types', () => {
    expect(NON_PROVISIONABLE_TYPES.size).toBeGreaterThan(0);
    expect(NON_PROVISIONABLE_TYPES.has('AWS::AppMesh::Mesh')).toBe(true);
    expect(NON_PROVISIONABLE_TYPES.has('AWS::CloudFormation::Macro')).toBe(true);
  });

  it('isNonProvisionable mirrors the generated set', () => {
    expect(isNonProvisionable('AWS::AppMesh::Mesh')).toBe(true);
    expect(isNonProvisionable('AWS::S3::Bucket')).toBe(false);
  });

  // Issue #3871: each disjunct on its own, since the route tests mock this
  // predicate whole. The Tier 3 arm is the mid-transition window (a provider
  // registered before the audit regen); the table arm is every registered
  // NON_PROVISIONABLE type after it.
  it('hasNoCloudControlHandlers answers true from EITHER set, false for a provisionable type', () => {
    expect(SDK_PROVIDER_NON_PROVISIONABLE_TYPES.has('AWS::AppMesh::Mesh')).toBe(false);
    expect(hasNoCloudControlHandlers('AWS::AppMesh::Mesh')).toBe(true);
    expect(isNonProvisionable('AWS::SQS::QueuePolicy')).toBe(false);
    expect(hasNoCloudControlHandlers('AWS::SQS::QueuePolicy')).toBe(true);
    expect(hasNoCloudControlHandlers('AWS::S3::Bucket')).toBe(false);
  });

  it('unsupportedTypeIssueUrl builds a 1-click pre-filled issue link', () => {
    const url = unsupportedTypeIssueUrl('AWS::Foo::Bar');
    expect(url).toContain('https://github.com/go-to-k/cdkd/issues/new');
    expect(url).toContain('labels=resource-support');
    // The resource type is URL-encoded into the title.
    expect(url).toContain(encodeURIComponent('AWS::Foo::Bar'));
  });
});

describe('CloudControlProvider.isSupportedResourceType (tier3-grounded)', () => {
  const isCC = (t: string) => CloudControlProvider.isSupportedResourceType(t);

  it('rejects NON_PROVISIONABLE (tier3) types so pre-flight fails fast', () => {
    expect(isCC('AWS::AppMesh::Mesh')).toBe(false);
    expect(isCC('AWS::CloudFormation::WaitConditionHandle')).toBe(false);
  });

  it('still accepts ordinary AWS:: types via the optimistic fallthrough', () => {
    expect(isCC('AWS::S3::Bucket')).toBe(true);
    expect(isCC('AWS::SomeBrandNew::Type')).toBe(true);
  });

  it('still rejects custom resources and non-AWS namespaces', () => {
    expect(isCC('Custom::MyThing')).toBe(false);
    expect(isCC('AWS::CloudFormation::CustomResource')).toBe(false);
    expect(isCC('Alexa::ASK::Skill')).toBe(false);
  });
});

describe('closedCloudControlRouteReason (#8602)', () => {
  it('names a reason true for each kind of closed Cloud Control route', () => {
    // A type AWS gave handlers but cdkd keeps on its SDK provider: never NON_PROVISIONABLE.
    expect(closedCloudControlRouteReason('AWS::CloudWatch::AnomalyDetector')).toBe(
      KEPT_DESPITE_CC_HANDLERS.get('AWS::CloudWatch::AnomalyDetector')
    );
    expect(closedCloudControlRouteReason('AWS::CloudWatch::AnomalyDetector')).not.toContain('NON_PROVISIONABLE');
    expect(closedCloudControlRouteReason('AWS::LakeFormation::Permissions')).toBe(CC_REFUSES_REASON);
    expect(closedCloudControlRouteReason('AWS::AppMesh::Mesh')).toBe(NO_CC_HANDLERS_REASON);
    expect(closedCloudControlRouteReason('AWS::FSx::FileSystem')).toBe(NO_CC_HANDLERS_REASON);
    expect(hasNoCloudControlHandlers('AWS::S3::Bucket')).toBe(false);
  });

  it('keeps every kept-despite-handlers type in the closed-route set', () => {
    for (const type of KEPT_DESPITE_CC_HANDLERS.keys()) {
      expect(SDK_PROVIDER_NON_PROVISIONABLE_TYPES.has(type)).toBe(true);
    }
  });
});
