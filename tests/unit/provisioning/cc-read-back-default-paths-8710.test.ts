import { describe, it, expect } from 'vite-plus/test';
import { withCcReadBackDefaultRemovals } from '../../../src/provisioning/cc-read-back-default-paths.js';
import { appliedModel } from '../../../src/provisioning/cc-patch-model.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

// go-to-k/cdkd#8710: a `t3` OpenSearch 3.1 domain with serverless vector
// acceleration on reads back `AIMLOptions` with the S3 vectors engine
// disabled beside it. Cloud Control applies every patch on top of that model,
// so `UpdateDomainConfig` received the engine and refused it ("S3 Vectors
// Engine features are only supported with Opensearch Optimized instance
// types"), on every update, even after the template dropped `AIMLOptions`.

const TYPE = 'AWS::OpenSearchService::Domain';
const AIML = { S3VectorsEngine: { Enabled: false }, ServerlessVectorAcceleration: { Enabled: true } };
const LIVE = { DomainName: 'd', UseCase: 'SEARCH', AIMLOptions: AIML };
const REMOVE_USE_CASE: JsonPatchOp = { op: 'remove', path: '/UseCase' };
const REMOVE_ENGINE: JsonPatchOp = { op: 'remove', path: '/AIMLOptions/S3VectorsEngine' };

describe('withCcReadBackDefaultRemovals: the disabled S3 vectors engine (go-to-k/cdkd#8710)', () => {
  it.each([
    ['declares the acceleration', { AIMLOptions: { ServerlessVectorAcceleration: { Enabled: true } } }],
    ['no longer declares AIMLOptions', {}],
  ])('drops the engine while the template %s, keeping the acceleration', (_, desired) => {
    const out = withCcReadBackDefaultRemovals(TYPE, [REMOVE_USE_CASE], desired, LIVE);
    expect(out).toEqual([REMOVE_USE_CASE, REMOVE_ENGINE]);
    expect(appliedModel(LIVE, out)?.['AIMLOptions']).toEqual({
      ServerlessVectorAcceleration: { Enabled: true },
    });
  });

  it('drops it under drift --revert, whose desired bag is the read-back', () => {
    expect(withCcReadBackDefaultRemovals(TYPE, [REMOVE_USE_CASE], LIVE, LIVE, true)).toEqual([
      REMOVE_USE_CASE,
      REMOVE_ENGINE,
    ]);
  });

  it('keeps an enabled engine, and leaves an AIMLOptions op of the template alone', () => {
    const enabled = { ...LIVE, AIMLOptions: { ...AIML, S3VectorsEngine: { Enabled: true } } };
    expect(withCcReadBackDefaultRemovals(TYPE, [REMOVE_USE_CASE], {}, enabled)).toEqual([
      REMOVE_USE_CASE,
    ]);
    const op: JsonPatchOp = { op: 'add', path: '/AIMLOptions', value: { ServerlessVectorAcceleration: { Enabled: true } } };
    expect(withCcReadBackDefaultRemovals(TYPE, [op], {}, LIVE)).toEqual([op]);
  });
});
