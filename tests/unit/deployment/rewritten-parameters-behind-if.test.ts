import { describe, expect, it } from 'vite-plus/test';
import {
  noteRewrittenParameters,
  parameterSourcesOf,
} from '../../../src/deployment/moved-source-reads.js';
import { noteReferenceSource } from '../../../src/deployment/secret-redaction/masked-sources.js';
import { recordSecretResolution } from '../../../src/deployment/secret-redaction/recording.js';
import {
  noteGivenNow,
  recordReferenceProvenanceEntry,
} from '../../../src/deployment/secret-redaction/reference-provenance.js';

const TOKEN = '{{resolve:secretsmanager:db}}';
const VALUE = 'q7Zr-secret-1';

/** The version a nested stack is told for a parameter whose stored form changed. */
function versionPassed(template: unknown): unknown {
  const bag = new Map<string, string>();
  recordSecretResolution(bag, TOKEN, VALUE, { pairEvidence: true });
  recordReferenceProvenanceEntry(bag, TOKEN, { versions: ['v1'] }, 'read');
  noteReferenceSource(VALUE, TOKEN, 'v1', undefined);
  noteGivenNow(bag, TOKEN, true);
  noteRewrittenParameters(bag, { P: '***' }, { P: TOKEN }, template);
  return parameterSourcesOf({ P: VALUE }, bag).get('P');
}

describe('a parameter of a nested stack that is stored in another form', () => {
  const read = { 'Fn::GetAtt': ['Up', 'Value'] };
  const chosen = (value: unknown) => ({ 'Fn::If': ['C', { P: value }, { Ref: 'AWS::NoValue' }] });

  it('is no edit where it reads another resource, also with the whole block behind an Fn::If', () => {
    expect(versionPassed({ P: read })).toBeDefined();
    expect(versionPassed(chosen(read))).toEqual(versionPassed({ P: read }));
  });

  it('is an edit where it reads none', () => {
    expect(versionPassed(chosen(TOKEN))).toEqual(versionPassed({ P: TOKEN }));
    expect(versionPassed(chosen(TOKEN))).not.toEqual(versionPassed(chosen(read)));
  });
});
