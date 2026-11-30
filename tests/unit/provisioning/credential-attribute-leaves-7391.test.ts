/**
 * go-to-k/cdkd#7391: the generated credential table decides typed leaves PER
 * LEAF in both state walks, so a credential struct's siblings (a verification
 * record's `State`, its DNS record name) are not masked, while the credential
 * member and a typed top-level credential are.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  credentialAttributeLeavesOf,
  withSecretPhysicalIdsMaskedInState,
} from '../../../src/provisioning/secret-physical-id.js';
import { producerSecretNeedles } from '../../../src/local/cross-stack-secrets.js';

const TOKEN = 'verification-token-value-0001';
const TXT = 'lattice-txt-value-0001';

const targetDomain = {
  resourceType: 'AWS::SecurityAgent::TargetDomain',
  physicalId: 'td-1',
  attributes: {
    VerificationDetails: {
      Method: 'DNS_TXT',
      DnsTxt: { Token: TOKEN, DnsRecordName: '_aws-verify.example.com', DnsRecordType: 'TXT' },
    },
  },
};
const endpointService = {
  resourceType: 'AWS::EC2::VPCEndpointService',
  physicalId: 'vpce-svc-1',
  attributes: {
    'PrivateDnsNameConfiguration.Value': TXT,
    'PrivateDnsNameConfiguration.State': 'verified',
    'PrivateDnsNameConfiguration.Name': '_vpce-verify',
  },
};
const latticeList = {
  resourceType: 'AWS::VpcLattice::DomainVerification',
  physicalId: 'dv-1',
  attributes: { TxtMethodConfig: [{ value: 'list-held-txt-value', name: '_lattice' }] },
};

describe('credentialAttributeLeavesOf: typed per leaf (go-to-k/cdkd#7391)', () => {
  it('masks a credential member, not its siblings', () => {
    expect(credentialAttributeLeavesOf(targetDomain)).toEqual([TOKEN]);
    expect(credentialAttributeLeavesOf(endpointService)).toEqual([TXT]);
    expect(credentialAttributeLeavesOf(latticeList)).toEqual(['list-held-txt-value']);
  });

  it('masks an IVS ingest configuration StreamKey end to end', () => {
    const key = 'skSKABCDefgh';
    const state = {
      resources: {
        Ingest: {
          resourceType: 'AWS::IVS::IngestConfiguration',
          physicalId: 'arn:aws:ivs:us-east-1:1:ingest-configuration/x',
          attributes: { StreamKey: key, State: 'ACTIVE' },
        },
        Consumer: {
          resourceType: 'AWS::SSM::Parameter',
          physicalId: 'p',
          properties: { Value: `rtmps://host/app/${key}` },
        },
      },
    };
    expect(credentialAttributeLeavesOf(state.resources.Ingest)).toEqual([key]);
    const masked = JSON.stringify(withSecretPhysicalIdsMaskedInState(state));
    expect(masked).not.toContain(key);
    expect(masked).toContain('ACTIVE');
  });
});

const LONG = 'db-password-value-long-0001';
const product = {
  resourceType: 'AWS::ServiceCatalog::CloudFormationProvisionedProduct',
  physicalId: 'pp-1',
  attributes: { Outputs: { Region: 'us-east-1', Enabled: 'true', DbPassword: LONG } },
};

describe('a member UNDER a credential map keeps the name-judged floor (go-to-k/cdkd#7391)', () => {
  it('credentialAttributeLeavesOf masks only the long member', () => {
    expect(credentialAttributeLeavesOf(product)).toEqual([LONG]);
  });

  it('producerSecretNeedles makes only the long member a needle, and not a typed one', () => {
    const needles = producerSecretNeedles({ resources: { P: product } });
    expect(needles.typed).toEqual([]);
    expect(needles.named).toEqual([LONG]);
  });

  it('producerSecretNeedles still applies the name rule to a member under the map', () => {
    // 9-15 characters: under the map floor (16), over the name rule's (8).
    const short = 'pw-123456789';
    const needles = producerSecretNeedles({
      resources: { P: { ...product, attributes: { Outputs: { Region: 'us-east-1', DbPassword: short } } } },
    });
    expect(needles.named).toEqual([short]);
  });
});

describe('producerSecretNeedles: typed per leaf (go-to-k/cdkd#7391)', () => {
  it('collects the credential member only, through list indices too', () => {
    const needles = producerSecretNeedles({
      resources: { TD: targetDomain, Svc: endpointService, DV: latticeList },
    });
    expect(new Set(needles.typed)).toEqual(new Set([TOKEN, TXT, 'list-held-txt-value']));
    expect(needles.named).toEqual([]);
  });
});
