import { describe, expect, it } from 'vite-plus/test';
import { ACMCertificateProvider } from '../../../src/provisioning/providers/acm-certificate-provider.js';
import {
  stampCcUnsetKeysAtCapture,
  unsetKeysForRead,
} from '../../../src/provisioning/cc-unset-at-capture.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::CertificateManager::Certificate';
const provider = new ACMCertificateProvider();

function captured(observed: Record<string, unknown>): ResourceState {
  const record = {
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: 'arn:aws:acm:us-east-1:123456789012:certificate/x',
    properties: { DomainName: 'a.example.test', ValidationMethod: 'DNS' },
    observedProperties: observed,
    attributes: {},
    dependencies: [],
  } as unknown as ResourceState;
  stampCcUnsetKeysAtCapture(record, provider, 'sdk');
  return record;
}

const aws = {
  DomainName: 'a.example.test',
  KeyAlgorithm: 'RSA-2048',
  SubjectAlternativeNames: ['a.example.test'],
  Tags: [],
};

describe('ACM keys DescribeCertificate fills after the request (#9351)', () => {
  it('a capture read before ACM filled them lists neither unset, so drift reports no change', () => {
    const record = captured({ DomainName: 'a.example.test', Tags: [] });
    expect(record.ccUnsetKeysAtCapture).not.toContain('KeyAlgorithm');
    expect(record.ccUnsetKeysAtCapture).not.toContain('SubjectAlternativeNames');
    expect(record.ccUnsetKeysAtCapture).toContain('CertificateAuthorityArn');
    expect(unsetKeysForRead(TYPE, record, aws, { ccRead: false, provider })).toEqual([]);
  });

  it('a key ACM may leave unset is still reported when AWS later holds it', () => {
    const record = captured({ DomainName: 'a.example.test', Tags: [] });
    const later = { ...aws, CertificateAuthorityArn: 'arn:aws:acm-pca:us-east-1:123456789012:x' };
    expect(unsetKeysForRead(TYPE, record, later, { ccRead: false, provider })).toEqual([
      'CertificateAuthorityArn',
    ]);
  });

  it('a capture lacking them drops exactly those two keys', () => {
    const full = provider.getDriftReadbackKeys(TYPE);
    expect(provider.getDriftReadbackKeys(TYPE, {})).toEqual(
      full.filter((key) => key !== 'KeyAlgorithm' && key !== 'SubjectAlternativeNames')
    );
    expect(provider.getDriftReadbackKeys(TYPE, { KeyAlgorithm: 'RSA_2048' })).toEqual(
      full.filter((key) => key !== 'SubjectAlternativeNames')
    );
  });

  it('the full key list is read when no capture is given', () => {
    expect(provider.getDriftReadbackKeys(TYPE)).toEqual(
      expect.arrayContaining(['KeyAlgorithm', 'SubjectAlternativeNames'])
    );
    expect(provider.getDriftReadbackKeys(TYPE, aws)).toEqual(
      expect.arrayContaining(['KeyAlgorithm', 'SubjectAlternativeNames'])
    );
  });
});
