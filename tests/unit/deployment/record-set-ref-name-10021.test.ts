import { describe, expect, it } from 'vite-plus/test';
import { cfnRefValueFromPhysicalId } from '../../../src/deployment/intrinsic-resolver/ref-values.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';

const RECORD = 'AWS::Route53::RecordSet';
const ref = (name: string, type = 'A'): string =>
  cfnRefValueFromPhysicalId(RECORD, `Z1|${name}|${type}`, (keys) =>
    keys[0] === 'Type' ? type : name
  );

describe('Ref of a Route 53 record is the name CloudFormation gives (#10021)', () => {
  // Left: the template's Name. Right: the Ref a CloudFormation stack returned for it.
  it.each([
    ['app.huntref.example.net.', 'app.huntref.example.net'],
    ['WWW.Hunts.Example.NET', 'www.hunts.example.net'],
    ['*.Api_x.Hunts.Example.NET.', '*.api_x.hunts.example.net'],
    ['\\052.Oct.refforms.example.net.', '\\052.oct.refforms.example.net'],
    ['a\\100b.refforms.example.net', 'a\\100b.refforms.example.net'],
    ['c@d.refforms.example.net.', 'c@d.refforms.example.net'],
    ['RefForms.example.net.', 'refforms.example.net'],
  ])('%s -> %s', (declared, expected) => {
    expect(ref(declared)).toBe(expected);
  });

  it('gives one value for every spelling of a name, `|` in it included', () => {
    for (const bare of ['example.net', '*.a.example.net', '_x._tcp.example.net', 'a|b.example.net']) {
      for (const spelling of [bare, bare.toUpperCase()]) {
        for (const dot of ['', '.']) expect(ref(`${spelling}${dot}`)).toBe(bare);
      }
    }
  });

  it('leaves a secret reference and a mask as they are', () => {
    const token = '{{resolve:secretsmanager:MySecret:SecretString:Name}}.example.net.';
    expect(ref(token)).toBe(token);
    expect(ref('***')).toBe('***');
  });

  it('a record set group keeps its generated name', () => {
    expect(cfnRefValueFromPhysicalId('AWS::Route53::RecordSetGroup', 'Z1|My-Group-AB12')).toBe(
      'My-Group-AB12'
    );
  });
});

describe('an alias target compares in the form Route 53 stores (#10021)', () => {
  const provider = new Route53Provider();
  const bag = (type: string, DNSName: string): Record<string, unknown> => {
    const AliasTarget = { HostedZoneId: 'Z1', DNSName };
    return type === RECORD
      ? { Name: 'a.example.net.', Type: 'A', AliasTarget }
      : { RecordSets: [{ Name: 'a.example.net.', Type: 'A', AliasTarget }] };
  };
  const drift = (type: string, declared: string, live: string) =>
    calculateResourceDrift(
      provider.canonicalizeDriftProperties(type, bag(type, declared)),
      provider.canonicalizeDriftProperties(type, bag(type, live)),
      { resourceType: type }
    );

  it.each([RECORD, 'AWS::Route53::RecordSetGroup'])('%s', (type) => {
    expect(drift(type, 'App.example.net', 'app.example.net.')).toEqual([]);
    expect(drift(type, 'app.example.net', 'other.example.net.')).not.toEqual([]);
  });
});
