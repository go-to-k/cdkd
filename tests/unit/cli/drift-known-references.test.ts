import { describe, expect, it } from 'vite-plus/test';
import { withKnownReferenceValues } from '../../../src/cli/commands/drift/known-references.js';
import { recordProvenPublicExpression } from '../../../src/deployment/secret-redaction/mask-only.js';
import { recordReferenceResolution } from '../../../src/deployment/secret-redaction/reference-provenance.js';

const TOKEN = '{{resolve:secretsmanager:known}}';
const [ONE, TWO] = [1, 2].map((n) => `00000000-0000-4000-8000-00000000000${n}`) as [string, string];

interface Read {
  region?: string | undefined;
  version?: string | undefined;
}
const valueOf = (sent: unknown, reads: Read[], use: 'print' | 'save'): unknown => {
  const secrets = new Map<string, string>();
  for (const { region = 'us-east-1', version } of reads) {
    recordReferenceResolution(secrets, TOKEN, { region, version, route: 'literal' });
  }
  const record = sent === undefined ? {} : { referenceProvenance: { [TOKEN]: sent } };
  const { K } = withKnownReferenceValues({ K: TOKEN }, { K: 'the-value' }, { record, secrets, use });
  return K === 'the-value';
};

describe('withKnownReferenceValues', () => {
  it.each<[string, unknown, Read[], boolean, boolean]>([
    ['the same version', { versions: [ONE] }, [{ version: ONE }], true, true],
    ['the same version and region', { region: 'us-east-1', versions: [ONE] }, [{ version: ONE }], true, true],
    ['another version', { versions: [ONE] }, [{ version: TWO }], false, false],
    ['the same version of another region', { region: 'eu-west-1', versions: [ONE] }, [{ version: ONE }], false, false],
    ['two versions sent', { versions: [ONE, TWO] }, [{ version: ONE }], false, false],
    ['two versions read', { versions: [ONE] }, [{ version: ONE }, { version: TWO }], false, false],
    ['a record without versions', { region: 'us-east-1' }, [{ version: ONE }], true, false],
    ['a record of an earlier version', undefined, [{ version: ONE }], true, false],
    ['a read without a version', { versions: [ONE] }, [{ version: undefined }], true, false],
  ])('%s', (_name, sent, reads, isPrinted, isSaved) => {
    expect([valueOf(sent, reads, 'print'), valueOf(sent, reads, 'save')]).toEqual([isPrinted, isSaved]);
  });

  it('knows the value of a public parameter', () => {
    const token = '{{resolve:ssm:/known/public}}';
    const secrets = new Map<string, string>();
    recordProvenPublicExpression(secrets, token, 'public');
    expect(withKnownReferenceValues({ K: token }, { K: 'public' }, { record: {}, secrets, use: 'save' })).toEqual({ K: 'public' });
  });

  it('keeps the text where one of its references is not known, and the other texts of the record', () => {
    const other = '{{resolve:secretsmanager:other}}';
    const secrets = new Map<string, string>();
    recordReferenceResolution(secrets, TOKEN, { region: 'us-east-1', version: ONE, route: 'literal' });
    const recorded = { L: [{ A: TOKEN, B: `${TOKEN}-${other}`, C: '***' }], N: 1, U: null };
    const resolved = { L: [{ A: 'a', B: 'a-b', C: 'clear' }], N: 1, U: null };
    const record = { referenceProvenance: { [TOKEN]: { versions: [ONE] } } };
    expect(withKnownReferenceValues(recorded, resolved, { record, secrets, use: 'save' })).toEqual({
      L: [{ A: 'a', B: `${TOKEN}-${other}`, C: '***' }],
      N: 1,
      U: null,
    });
  });
});
