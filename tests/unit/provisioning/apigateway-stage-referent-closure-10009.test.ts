/**
 * go-to-k/cdkd#10009 (recurrence of #7538): every stage setting CloudFormation
 * keeps on removal has a verdict on the resource it names, and every one that
 * blocks a delete is let go in all three places: the update of the deploy that
 * drops it, a later update, and the refused delete.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { APIGatewayClient } from '@aws-sdk/client-api-gateway';
import { CC_TOP_LEVEL_REMOVALS, keepsRemovedValue } from '../../../src/provisioning/cc-top-level-removals.js';
import {
  STAGE_KEPT_ON_REMOVAL,
  STAGE_REFERENTS,
  keptReferentDetachOps,
  withKeptRemovals,
} from '../../../src/provisioning/providers/apigateway/removal-restore.js';
import {
  detachStackStages,
  type StageReferent,
} from '../../../src/provisioning/providers/apigateway/stage-referent-detach.js';
import { deployStackRecordsView, withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';

const STAGE = 'AWS::ApiGateway::Stage';
/** What each blocking setting holds, and the record of the resource it names. */
const HELD: Record<string, { value: unknown; type: string; id: string; referent: StageReferent }> = {
  ClientCertificateId: {
    value: 'cert-1',
    type: 'AWS::ApiGateway::ClientCertificate',
    id: 'cert-1',
    referent: { kind: 'certificate', id: 'cert-1' },
  },
  CanarySetting: {
    value: { DeploymentId: 'dep-2' },
    type: 'AWS::ApiGateway::Deployment',
    id: 'dep-2',
    referent: { kind: 'canary', id: 'dep-2', restApiId: 'api-1' },
  },
  DocumentationVersion: {
    value: 'v1',
    type: 'AWS::ApiGateway::DocumentationVersion',
    id: 'v1|api-1',
    referent: { kind: 'documentation', id: 'v1', restApiId: 'api-1' },
  },
};
/** Names a resource AWS deletes while the stage uses it, or names none. */
const NOT_BLOCKING = ['AccessLogSetting', 'CacheClusterEnabled', 'Description', 'TracingEnabled'];
/** Kept by CloudFormation but never cleared by a template removal on the SDK route. */
const REQUIRED_ON_SDK_ROUTE = ['DeploymentId', 'CacheClusterSize'];

const blocking = Object.entries(STAGE_REFERENTS).flatMap(([key, rule]) => (rule === null ? [] : [{ key, rule }]));

describe('every kept stage setting has a referent verdict (go-to-k/cdkd#10009)', () => {
  const send = vi.fn();
  beforeEach(() => send.mockReset().mockResolvedValue({}));

  it('classifies every setting the provider or the measured ledger keeps', () => {
    expect(Object.keys(STAGE_REFERENTS).sort()).toEqual(Object.keys(STAGE_KEPT_ON_REMOVAL).sort());
    expect(blocking.map(({ key }) => key).sort()).toEqual(Object.keys(HELD).sort());
    const ledger = Object.entries(CC_TOP_LEVEL_REMOVALS.get(STAGE) ?? {})
      .filter(([, row]) => keepsRemovedValue(row))
      .map(([key]) => key);
    expect(ledger.length).toBeGreaterThan(5);
    const known = [...Object.keys(HELD), ...NOT_BLOCKING, ...REQUIRED_ON_SDK_ROUTE];
    expect(ledger.filter((key) => !known.includes(key))).toEqual([]);
  });

  it.each(blocking)('$key: the deploy that drops it, and a later one, let it go only for its own referent', ({ key, rule }) => {
    const { value, type, id } = HELD[key]!;
    const previous = { RestApiId: 'api-1', [key]: value };
    for (const gone of [true, false]) {
      const mode = {
        kind: 'template' as const,
        removedInThisDeploy: (t: string, physicalId: string) =>
          t === type && physicalId === (gone ? id : `${id}-other`) ? { RestApiId: 'api-1' } : undefined,
        recordObservedProperties: { [key]: value },
      };
      const desired = withKeptRemovals(
        STAGE_KEPT_ON_REMOVAL, { RestApiId: 'api-1' }, previous, mode, 'Stage', STAGE_REFERENTS
      );
      expect(desired[key]).toEqual(gone ? undefined : value);
      const later = keptReferentDetachOps({ RestApiId: 'api-1' }, { RestApiId: 'api-1' }, mode);
      expect(later).toEqual(gone ? [rule.detach] : []);
    }
  });

  it.each(blocking)('$key: a refused delete detaches the stage that keeps it, never one that declares it', async ({ key, rule }) => {
    const { value, referent } = HELD[key]!;
    const stage = (name: string, declared: Record<string, unknown>): ResourceState =>
      ({
        resourceType: STAGE,
        physicalId: name,
        properties: { RestApiId: 'api-1', ...declared },
        observedProperties: { RestApiId: 'api-1', [key]: value },
      }) as ResourceState;
    const records = { Keeps: stage('keeps', {}), Declares: stage('declares', { [key]: value }) };
    const detached = await withStackRecords(deployStackRecordsView(records, { ...records }, new Set()), () =>
      detachStackStages({ send } as unknown as APIGatewayClient, referent, { warn: vi.fn() })
    );
    expect(detached).toBe(1);
    expect(send.mock.calls.map(([command]) => (command as { input: unknown }).input)).toEqual([
      { restApiId: 'api-1', stageName: 'keeps', patchOperations: [rule.detach] },
    ]);
    expect(records.Keeps.observedProperties).not.toHaveProperty(key);
  });
});
