import { describe, it, expect } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { RedactedAttributeRead } from '../../../src/deployment/intrinsic-function-resolver.js';

const remedyFor = (
  reads: readonly RedactedAttributeRead[],
  resources: Record<string, { resourceType?: string }> = {},
  causeScoped?: boolean
): string =>
  (
    DeployEngine as unknown as {
      maskedRecordRemedyFor(
        reads: readonly RedactedAttributeRead[],
        resources: Record<string, { resourceType?: string }>,
        causeScoped?: boolean
      ): string;
    }
  ).maskedRecordRemedyFor(reads, resources, causeScoped);

const attr = (logicalId: string, attributeName: string): RedactedAttributeRead => ({
  kind: 'attribute',
  logicalId,
  key: attributeName,
  display: `${logicalId}.${attributeName}`,
});

const refKey = (logicalId: string, key: string): RedactedAttributeRead => ({
  kind: 'ref-state-key',
  logicalId,
  key,
  display: `Ref ${logicalId} (state key ${key})`,
});

const crossStack = (display: string): RedactedAttributeRead => ({ kind: 'cross-stack', display });

const nested = (id: string) => ({ [id]: { resourceType: 'AWS::CloudFormation::Stack' } });

const IMPORT_VALUE = crossStack(
  "Fn::ImportValue 'SharedDbSecret' (producer ProducerStack / us-east-1)"
);
const GET_STACK_OUTPUT = crossStack(
  "Fn::GetStackOutput 'DbSecret' (producer ProducerStack / us-east-1)"
);
const NESTED_STACK = crossStack('nested stack Child Outputs.Foo');

describe('maskedRecordRemedyFor — one arm per reads shape (issue #2847)', () => {
  it('names the GetAtt TARGET for the local shape, not the consumer', () => {
    const remedy = remedyFor([attr('Cr', 'Secret')]);

    expect(remedy).toMatch(/^Re-import with: cdkd import '<stack>' --resource 'Cr=<physicalId>' --force$/m);
    expect(remedy).not.toContain('ANOTHER stack');
  });

  it('names the RESOURCE for a dotted attribute path, not a prefix of the path', () => {
    const remedy = remedyFor([attr('Cr', 'Endpoint.Password')]);

    expect(remedy).toContain("--resource 'Cr=<physicalId>'");
    expect(remedy).not.toContain('Cr.Endpoint=');
  });

  it.each([
    ['Fn::ImportValue', IMPORT_VALUE],
    ['Fn::GetStackOutput', GET_STACK_OUTPUT],
    ['nested stack Outputs', NESTED_STACK],
  ])('refuses to advise a local re-import for the %s shape', (_name, read) => {
    const remedy = remedyFor([read]);
    expect(remedy).toContain('The read above resolves');

    expect(remedy).not.toContain('cdkd import');
    expect(remedy).toContain('ANOTHER stack');
    expect(remedy).toContain('producer stack');
  });

  it('numbers the cross-stack sentence across all three arms', () => {
    expect(remedyFor([IMPORT_VALUE])).toContain('The read above resolves through');
    expect(remedyFor([attr('Cr', 'Secret'), IMPORT_VALUE])).toContain(
      'One of the reads above resolves through'
    );
    expect(remedyFor([IMPORT_VALUE, GET_STACK_OUTPUT])).toContain(
      'Some of the reads above resolve through'
    );
  });

  it('never advises the nested-stack shape as a local id, which the typo guard would ACCEPT', () => {
    const remedy = remedyFor([NESTED_STACK]);

    expect(remedy).toContain('ANOTHER stack');
  });

  it('emits BOTH arms when the reads mix local and cross-stack entries', () => {
    const remedy = remedyFor([attr('Cr', 'Secret'), IMPORT_VALUE]);

    expect(remedy).toContain("--resource 'Cr=<physicalId>'");
    expect(remedy).toContain('ANOTHER stack');
  });

  it('de-duplicates repeated targets and emits ONE COMMAND PER distinct target', () => {
    const remedy = remedyFor([attr('Cr', 'Secret'), attr('Cr', 'Other'), attr('Db', 'Password')]);

    expect(remedy).toMatch(/^Re-import with: cdkd import '<stack>' --resource 'Cr=<physicalId>' --force$/m);
    expect(remedy).toMatch(/^Re-import with: cdkd import '<stack>' --resource 'Db=<physicalId>' --force$/m);
    expect(remedy.match(/cdkd import/g)?.length).toBe(2);
    expect(remedy.split('\n').slice(-2)).toEqual([
      "Re-import with: cdkd import '<stack>' --resource 'Cr=<physicalId>' --force",
      "Re-import with: cdkd import '<stack>' --resource 'Db=<physicalId>' --force",
    ]);
  });

  it('routes a MASKED nested-stack output to the cross-stack arm despite its local KIND', () => {
    const remedy = remedyFor([attr('Child', 'Outputs.DbPassword')], nested('Child'));

    expect(remedy).not.toContain('cdkd import');
    expect(remedy).not.toContain('--resource Child=');
    expect(remedy).toContain('ANOTHER stack');
  });

  it('still treats an ordinary dotted attribute as LOCAL', () => {
    const remedy = remedyFor([attr('Cr', 'Endpoint.Address')]);

    expect(remedy).toContain("--resource 'Cr=<physicalId>'");
    expect(remedy).not.toContain('ANOTHER stack');
  });

  it('treats an Outputs.* attribute on a NON-nested-stack resource as LOCAL', () => {
    const remedy = remedyFor([attr('Pp', 'Outputs.DbEndpoint')], {
      Pp: { resourceType: 'AWS::ServiceCatalog::CloudFormationProvisionedProduct' },
    });

    expect(remedy).toContain("--resource 'Pp=<physicalId>'");
    expect(remedy).not.toContain('ANOTHER stack');
  });

  it('routes the Ref state-key kind to the LOCAL arm and names the right resource', () => {
    const remedy = remedyFor([refKey('MyTable', 'TableName')]);

    expect(remedy).toMatch(/^Re-import with: cdkd import '<stack>' --resource 'MyTable=<physicalId>' --force$/m);
    expect(remedy).not.toContain('ANOTHER stack');
    expect(remedy).not.toContain('--resource Ref=');
  });

  it("corrects the refusal's own 'stop reading it' advice for a Ref entry", () => {
    const remedy = remedyFor([refKey('MyTable', 'TableName')]);

    expect(remedy).toContain("CDKD's own read");
    expect(remedy).toContain('does not apply');
  });

  it('does NOT emit the Ref clause for the ordinary GetAtt shape', () => {
    expect(remedyFor([attr('Cr', 'Secret')])).not.toContain("CDKD's own read");
  });

  it('emits ONE command for a resource reached by BOTH a Ref and a GetAtt read', () => {
    const remedy = remedyFor([attr('MyTable', 'TableARN'), refKey('MyTable', 'TableName')]);

    expect(remedy.match(/cdkd import/g)?.length).toBe(1);
    expect(remedy).toContain("--resource 'MyTable=<physicalId>'");
    expect(remedy).not.toContain('ANOTHER stack');
  });

  it('does not advise a local re-import for a Ref whose target is a NESTED STACK', () => {
    const remedy = remedyFor([refKey('Child', 'TableName')], nested('Child'));

    expect(remedy).not.toContain('cdkd import');
    expect(remedy).toContain('ANOTHER stack');
  });

  it('names the REAL record for a logical id that mimics the Ref rendering', () => {
    const remedy = remedyFor([attr('Ref Foo (state key X)', 'SomeAttr')], {
      Foo: { resourceType: 'AWS::SQS::Queue' },
      'Ref Foo (state key X)': { resourceType: 'AWS::SQS::Queue' },
    });

    expect(remedy).toContain('Ref Foo (state key X)');
    expect(remedy).toContain('the command is withheld');
    expect(remedy).not.toContain('--resource Ref Foo (state key X)=<physicalId>');
    expect(remedy).toContain('Re-import the record that HOLDS the mask for ');
    expect(remedy).not.toContain('cause (3)');
    const scoped = remedyFor(
      [attr('Ref Foo (state key X)', 'SomeAttr')],
      { 'Ref Foo (state key X)': { resourceType: 'AWS::SQS::Queue' } },
      true
    );
    expect(scoped).toContain('If cause (3) applies, re-import the record that HOLDS the mask for ');
    expect(scoped).not.toMatch(/(^|\. )Re-import the record that HOLDS the mask/);
    expect(remedy).not.toContain('--resource Foo=');
    expect(remedy).not.toContain(' Foo,');
    expect(remedy).not.toContain("CDKD's own read");
  });

  it('does NOT emit the Ref clause for a GetAtt whose ATTRIBUTE merely mimics one', () => {
    const remedy = remedyFor([attr('Foo', 'Ref Bar (state key X)')], {
      Foo: { resourceType: 'AWS::SQS::Queue' },
    });

    expect(remedy).toContain("--resource 'Foo=<physicalId>'");
    expect(remedy).not.toContain("CDKD's own read");
  });

  it.each([['Custom::MyThing'], ['AWS::CloudFormation::CustomResource']])(
    'withholds the re-import command for a %s target and says why',
    (resourceType) => {
      const remedy = remedyFor([attr('Cr', 'Secret')], { Cr: { resourceType } });

      expect(remedy).not.toContain('cdkd import');
      expect(remedy).toContain('Do NOT re-import Cr');
      expect(remedy).not.toContain('ANOTHER stack');
      expect(remedy).not.toContain('Cause (1) above');
      expect(remedyFor([attr('Cr', 'Secret')], { Cr: { resourceType } }, true)).toContain(
        'Cause (1) above is the one that applies to it.'
      );
    }
  );

  it('still emits the command for an ordinary type (scope control for the custom-resource arm)', () => {
    const remedy = remedyFor([attr('Cr', 'Secret')], { Cr: { resourceType: 'AWS::SSM::Parameter' } });

    expect(remedy).toContain("--resource 'Cr=<physicalId>'");
    expect(remedy).not.toContain('Do NOT re-import');
  });

  it('mixes the arms: a custom resource beside an ordinary local target', () => {
    const remedy = remedyFor([attr('Cr', 'Secret'), attr('Db', 'Password')], {
      Cr: { resourceType: 'Custom::MyThing' },
      Db: { resourceType: 'AWS::SSM::Parameter' },
    });

    expect(remedy).toContain("--resource 'Db=<physicalId>'");
    expect(remedy).toContain('Do NOT re-import Cr');
    // Keep the quote: the builder quotes the argument, so a check for bare `--resource Cr=` can
    // never fail.
    expect(remedy).not.toContain("--resource 'Cr=");
    expect(remedy.match(/cdkd import/g)?.length).toBe(1);
  });

  it('treats an entry carrying NO logicalId as FOREIGN, which never emits a command', () => {
    const remedy = remedyFor([crossStack('some future shape nobody has written yet')]);

    expect(remedy).not.toContain('cdkd import');
    expect(remedy).toContain('ANOTHER stack');
  });

  it('withholds the command for a quote-bearing logical id rather than escaping it', () => {
    const remedy = remedyFor([attr("Bob's-Table", 'Arn')], {
      "Bob's-Table": { resourceType: 'AWS::SQS::Queue' },
    });

    expect(remedy).toContain('the command is withheld');
    expect(remedy).toContain("Bob's-Table");
    expect(remedy).not.toContain(`--resource Bob'\\''s-Table=<physicalId>`);
    expect(remedy).not.toContain(`--resource Bob's-Table=`);
  });

  it('a CONTROL-CHARACTER logical id reaches neither the command nor the line raw', () => {
    const ESC = String.fromCharCode(0x1b);
    const CR = String.fromCharCode(0x0d);
    const evil = `Prod${ESC}[2K${CR}Evil`;

    const local = remedyFor([attr(evil, 'Arn')], {
      [evil]: { resourceType: 'AWS::SQS::Queue' },
    });
    expect(local, 'a raw ESC reached the local arm').not.toContain(ESC);
    expect(local, 'a raw CR reached the local arm').not.toContain(CR);
    expect(local).toContain('the command is withheld');
    expect(local).toContain('Prod');

    const unclearable = remedyFor([attr(evil, 'Arn')], {
      [evil]: { resourceType: 'Custom::Thing' },
    });
    expect(unclearable, 'a raw ESC reached the unclearable arm').not.toContain(ESC);
    expect(unclearable, 'a raw CR reached the unclearable arm').not.toContain(CR);
    expect(unclearable).toContain('Do NOT re-import');
    expect(unclearable).toContain('Prod');
  });

  it('routes a HYPHENATED logical id to the LOCAL arm — the round-4 blocker, remedy side', () => {
    const attrRemedy = remedyFor([attr('My-Table', 'Arn')], {
      'My-Table': { resourceType: 'AWS::SQS::Queue' },
    });
    expect(attrRemedy).toContain("--resource 'My-Table=<physicalId>'");
    expect(attrRemedy).not.toContain('ANOTHER stack');

    const refRemedy = remedyFor([refKey('My-Table', 'TableName')], {
      'My-Table': { resourceType: 'AWS::S3Tables::Table' },
    });
    expect(refRemedy).toContain("--resource 'My-Table=<physicalId>'");
    expect(refRemedy).toContain("CDKD's own read");
    expect(refRemedy).not.toContain('ANOTHER stack');
  });
});
