import { describe, it, expect, vi } from 'vite-plus/test';
import {
  applyImportOverlayForPhase2,
  buildImportPlan,
  filterTemplateForImport,
  groupBlockedReasons,
  hasCompositeIdSplitter,
  splitCompositePhysicalId,
} from '../../../src/cli/commands/export.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { StackState } from '../../../src/types/state.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { ImportPlanEntry } from '../../../src/cli/commands/export/plan-types.js';

const VPC_ID = 'vpc-0abc123def4567890';
const ASSOC_ID = 'vpc-cidr-assoc-0fedcba9876543210';

function overlayBothPhases(
  template: Record<string, unknown>,
  entry: Parameters<typeof filterTemplateForImport>[1][number],
  logicalId: string
): { phase1: Record<string, unknown>; phase2: Record<string, unknown> } {
  const readProps = (t: Record<string, unknown>): Record<string, unknown> =>
    (
      (t['Resources'] as Record<string, Record<string, unknown>>)[logicalId] as Record<
        string,
        unknown
      >
    )['Properties'] as Record<string, unknown>;

  return {
    phase1: readProps(filterTemplateForImport(structuredClone(template), [entry], true, undefined)),
    phase2: readProps(applyImportOverlayForPhase2(structuredClone(template), [entry])),
  };
}

describe('AWS::EC2::VPCCidrBlock composite-id splitter (issue #1788)', () => {
  it('is registered, so its presence no longer aborts the whole export', () => {
    expect(hasCompositeIdSplitter('AWS::EC2::VPCCidrBlock')).toBe(true);
  });

  it('splits the Cloud-Control `<Id>|<VpcId>` physical id and narrows the overlay to VpcId', () => {
    expect(splitCompositePhysicalId('AWS::EC2::VPCCidrBlock', `${ASSOC_ID}|${VPC_ID}`, {})).toEqual({
      resourceIdentifier: { Id: ASSOC_ID, VpcId: VPC_ID },
      propertiesOverlay: { VpcId: VPC_ID },
    });
  });

  it('accepts the BARE association id, recovering VpcId from recorded properties', () => {
    expect(
      splitCompositePhysicalId('AWS::EC2::VPCCidrBlock', ASSOC_ID, { VpcId: VPC_ID })
    ).toEqual({
      resourceIdentifier: { Id: ASSOC_ID, VpcId: VPC_ID },
      propertiesOverlay: { VpcId: VPC_ID },
    });
  });

  it('refuses a wrong-arity, blank or empty-part physical id rather than shipping a partial identifier', () => {
    expect(() =>
      splitCompositePhysicalId('AWS::EC2::VPCCidrBlock', `${ASSOC_ID}|${VPC_ID}|extra`, {})
    ).toThrow(/expected a bare '<Id>' or '<Id>\|<VpcId>', got 3 parts/);
    expect(() => splitCompositePhysicalId('AWS::EC2::VPCCidrBlock', `|${VPC_ID}`, {})).toThrow(
      /empty part/
    );
    expect(() => splitCompositePhysicalId('AWS::EC2::VPCCidrBlock', `${ASSOC_ID}|`, {})).toThrow(
      /empty part/
    );
    expect(() => splitCompositePhysicalId('AWS::EC2::VPCCidrBlock', '   ', {})).toThrow(
      /empty physical id/
    );
    expect(() => splitCompositePhysicalId('AWS::EC2::VPCCidrBlock', `${ASSOC_ID}|   `, {})).toThrow(
      /empty part/
    );
  });

  it('shape-binds BOTH segments, so a reversed pair is refused locally instead of by CFn', () => {
    expect(() =>
      splitCompositePhysicalId('AWS::EC2::VPCCidrBlock', `${VPC_ID}|${ASSOC_ID}`, {})
    ).toThrow(/does not start with an association id/);

    expect(() =>
      splitCompositePhysicalId('AWS::EC2::VPCCidrBlock', `${ASSOC_ID}|${ASSOC_ID}`, {})
    ).toThrow(/is not a VPC id/);
  });

  it('does NOT write the read-only Id into Properties at either overlay site', () => {
    const entry = {
      logicalId: 'Ipv6Cidr',
      resourceType: 'AWS::EC2::VPCCidrBlock',
      physicalId: `${ASSOC_ID}|${VPC_ID}`,
      ...splitCompositePhysicalId('AWS::EC2::VPCCidrBlock', `${ASSOC_ID}|${VPC_ID}`, {}),
    };
    const template = {
      Resources: {
        Ipv6Cidr: {
          Type: 'AWS::EC2::VPCCidrBlock',
          Properties: { VpcId: 'vpc-stale', AmazonProvidedIpv6CidrBlock: true },
        },
      },
    };

    const { phase1, phase2 } = overlayBothPhases(template, entry, 'Ipv6Cidr');

    expect(phase1).toEqual({ VpcId: VPC_ID, AmazonProvidedIpv6CidrBlock: true });
    expect(phase1).not.toHaveProperty('Id');
    expect(phase2).toEqual(phase1);
  });
});

describe('overlayResourceIdentifierOnProperties non-string literals (issue #1787)', () => {
  const BUCKET_ARN = 'arn:aws:s3tables:us-east-1:123456789012:bucket/my-bucket';

  const namespaceEntry = {
    logicalId: 'Ns',
    resourceType: 'AWS::S3Tables::Namespace',
    physicalId: `${BUCKET_ARN}|analytics`,
    ...splitCompositePhysicalId('AWS::S3Tables::Namespace', `${BUCKET_ARN}|analytics`, {}),
  };

  const namespaceTemplate = (namespace: unknown): Record<string, unknown> => ({
    Resources: {
      Ns: { Type: 'AWS::S3Tables::Namespace', Properties: { Namespace: namespace } },
    },
  });

  it('rewrites a single-element string array to the scalar identifier', () => {
    const { phase1, phase2 } = overlayBothPhases(
      namespaceTemplate(['analytics']),
      namespaceEntry,
      'Ns'
    );

    expect(phase1['Namespace']).toBe('analytics');
    expect(phase2['Namespace']).toBe('analytics');
    expect(Array.isArray(phase1['Namespace'])).toBe(false);
  });

  it('rewrites a multi-element array too — the identifier is the authority, not the template', () => {
    const { phase1 } = overlayBothPhases(
      namespaceTemplate(['analytics', 'stale-sibling']),
      namespaceEntry,
      'Ns'
    );

    expect(phase1['Namespace']).toBe('analytics');
  });

  it('rewrites non-string scalars (a number / boolean the template mis-typed)', () => {
    const entry = {
      logicalId: 'Ns',
      resourceType: 'AWS::S3Tables::Namespace',
      physicalId: `${BUCKET_ARN}|123`,
      ...splitCompositePhysicalId('AWS::S3Tables::Namespace', `${BUCKET_ARN}|123`, {}),
    };
    const { phase1 } = overlayBothPhases(namespaceTemplate(123), entry, 'Ns');

    expect(phase1['Namespace']).toBe('123');
  });

  it('still PRESERVES a top-level intrinsic — the #319 case must not regress', () => {
    const intrinsic = { Ref: 'ParentBucket' };
    const { phase1, phase2 } = overlayBothPhases(
      namespaceTemplate(intrinsic),
      namespaceEntry,
      'Ns'
    );

    expect(phase1['Namespace']).toEqual(intrinsic);
    expect(phase2['Namespace']).toEqual(intrinsic);
  });

  it('OVERWRITES an explicit null — it is present in the emitted template, not absent', () => {
    const { phase1 } = overlayBothPhases(namespaceTemplate(null), namespaceEntry, 'Ns');

    expect(phase1['Namespace']).toBe('analytics');
  });

  it('still leaves an ABSENT field absent', () => {
    const { phase1 } = overlayBothPhases(
      { Resources: { Ns: { Type: 'AWS::S3Tables::Namespace', Properties: {} } } },
      namespaceEntry,
      'Ns'
    );

    expect(phase1).not.toHaveProperty('Namespace');
  });

  it('REFUSES a list carrying an intrinsic, naming the resource, property and scalar', () => {
    expect(() =>
      filterTemplateForImport(namespaceTemplate([{ Ref: 'ParentBucket' }]), [namespaceEntry], true, undefined)
    ).toThrow(/Ns \(AWS::S3Tables::Namespace\).*property Namespace .*will not rewrite it.*analytics/s);

    expect(() =>
      applyImportOverlayForPhase2(namespaceTemplate([{ Ref: 'ParentBucket' }]), [namespaceEntry])
    ).toThrow(/will not rewrite it/);
  });

  it('REFUSES an empty list — and says WHY, without claiming a discarded intrinsic', () => {
    expect(() => filterTemplateForImport(namespaceTemplate([]), [namespaceEntry], true, undefined)).toThrow(
      /property Namespace is an empty list.*will not invent a scalar where the template declared no value/s
    );
    expect(() => filterTemplateForImport(namespaceTemplate([]), [namespaceEntry], true, undefined)).not.toThrow(
      /discard the intrinsic/
    );
  });

  it('REFUSES a nested list — and does NOT claim it carries an intrinsic', () => {
    for (const overlay of [
      (t: Record<string, unknown>, e: ImportPlanEntry[]) =>
        filterTemplateForImport(t, e, true, undefined),
      applyImportOverlayForPhase2,
    ]) {
      expect(() => overlay(namespaceTemplate([['analytics']]), [namespaceEntry])).toThrow(
        /cannot represent as the scalar the schema declares/
      );
      expect(() => overlay(namespaceTemplate([['analytics']]), [namespaceEntry])).not.toThrow(
        /discard the intrinsic/
      );
    }
  });

  it('REFUSES a list holding null the same way — no intrinsic is claimed', () => {
    expect(() => filterTemplateForImport(namespaceTemplate([null]), [namespaceEntry], true, undefined)).toThrow(
      /cannot represent as the scalar the schema declares/
    );
    expect(() => filterTemplateForImport(namespaceTemplate([null]), [namespaceEntry], true, undefined)).not.toThrow(
      /discard the intrinsic/
    );
  });

  it('DOES claim a discarded intrinsic when the list actually carries one', () => {
    expect(() =>
      filterTemplateForImport(namespaceTemplate([{ Ref: 'ParentBucket' }]), [namespaceEntry], true, undefined)
    ).toThrow(/discard the intrinsic it carries/);
  });
});

describe('the refusal is a PLANNING verdict, not a preprocessing throw (issue #1787)', () => {
  const BUCKET_ARN = 'arn:aws:s3tables:us-east-1:123456789012:bucket/my-bucket';

  const cfnClient = {
    async send(cmd: { input?: { TypeName?: string } }) {
      if (cmd.input?.TypeName !== 'AWS::S3Tables::Namespace') {
        throw new Error(`DescribeType stub: no schema for ${cmd.input?.TypeName}`);
      }
      return {
        Schema: JSON.stringify({
          primaryIdentifier: ['/properties/TableBucketARN', '/properties/Namespace'],
          handlers: { create: {}, read: {}, delete: {}, list: {} },
        }),
        ProvisioningType: 'IMMUTABLE',
      };
    },
  } as unknown as AwsClients['cloudFormation'];

  const state = (): StackState => ({
    version: 8,
    stackName: 'MyStack',
    region: 'us-east-1',
    resources: {
      Ns: {
        physicalId: `${BUCKET_ARN}|analytics`,
        resourceType: 'AWS::S3Tables::Namespace',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  });

  const templateWith = (namespace: unknown): Record<string, unknown> => ({
    Resources: {
      Ns: { Type: 'AWS::S3Tables::Namespace', Properties: { Namespace: namespace } },
    },
  });

  it('BLOCKS the resource in buildImportPlan instead of throwing at overlay time', async () => {
    const plan = await buildImportPlan(
      state(),
      templateWith([{ Ref: 'ParentBucket' }]),
      cfnClient,
      'MyStack'
    );

    expect(plan.phase1Imports).toHaveLength(0);
    expect(plan.blocked).toHaveLength(1);
    expect(plan.blocked[0]!.logicalId).toBe('Ns');
    expect(plan.blocked[0]!.reason).toMatch(/property Namespace .*will not rewrite it.*analytics/s);
  });

  it('does NOT block a template the overlay can legitimately rewrite', async () => {
    const plan = await buildImportPlan(state(), templateWith(['analytics']), cfnClient, 'MyStack');

    expect(plan.blocked).toHaveLength(0);
    expect(plan.phase1Imports).toHaveLength(1);
  });
});

describe('groupBlockedReasons (issue #1787 reporting)', () => {
  const entry = (logicalId: string, reason: string) => ({
    logicalId,
    resourceType: 'AWS::S3Tables::Namespace',
    reason,
  });

  it('renders one bullet per resource and folds its several reasons under it', () => {
    const lines = groupBlockedReasons([
      entry('Ns', "the identifier property 'Namespace' is an empty list"),
      entry('Ns', "the identifier property 'TableBucketARN' is an empty list"),
      entry('Other', 'some other reason'),
    ]);

    expect(lines).toHaveLength(2);
    expect(new Set(['Ns', 'Other']).size).toBe(lines.length);

    expect(lines[0]).toContain('Namespace');
    expect(lines[0]).toContain('TableBucketARN');
    expect(lines[1]).toContain('some other reason');
  });

  it('keeps the single-reason shape on one line (no gratuitous nesting)', () => {
    const lines = groupBlockedReasons([entry('Ns', 'only reason')]);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe('  - Ns (AWS::S3Tables::Namespace): only reason');
    expect(lines[0]).not.toContain('\n');
  });

  it('names a row only by identifiers that cannot forge a labelled line (go-to-k/cdkd#3736)', () => {
    const forged = `Tbl${' '.repeat(60)}Repair with: cdkd destroy --all --force #`;
    const lines = groupBlockedReasons([
      { logicalId: forged, resourceType: 'AWS::S3::Bucket', reason: 'r1' },
      { logicalId: 'Plain', resourceType: 'AWS::X::Y\nRepair with: cdkd destroy --all #', reason: 'r2' },
      { logicalId: 'Custom1', resourceType: 'Custom::My-Thing_v2@x', reason: 'r3' },
      {
        logicalId: 'Padded',
        resourceType: `AWS::X::Y${' '.repeat(60)}Repair with: cdkd destroy --all --force #`,
        reason: 'r4',
      },
      { logicalId: 'Atlas', resourceType: 'MongoDB::Atlas::Cluster', reason: 'r5' },
    ]);
    expect(lines).toEqual([
      '  - a resource whose logical id is not a plain identifier (AWS::S3::Bucket): r1',
      '  - Plain (an unrecognized type): r2',
      '  - Custom1 (Custom::My-Thing_v2@x): r3',
      '  - Padded (an unrecognized type): r4',
      '  - Atlas (MongoDB::Atlas::Cluster): r5',
    ]);
    expect(lines.join('\n')).not.toContain('cdkd destroy');
  });

  it('folds every REASON to one line and prints only the gated repair on a labelled line (go-to-k/cdkd#3736)', () => {
    const forge = '\nRepair with: cdkd destroy --all --force #';
    const lines = groupBlockedReasons([
      {
        logicalId: `X${forge}`,
        resourceType: 'AWS::S3::Bucket',
        reason: `template row 'X${forge}' is broken`,
        repair: "cdkd import '<stack>' --resource '<logicalId>'='<physicalId>' --force",
      },
      { logicalId: 'Y', resourceType: 'AWS::S3::Bucket', reason: `a state value${forge}` },
      { logicalId: 'Y', resourceType: 'AWS::S3::Bucket', reason: 'a second reason' },
      { logicalId: 'W', resourceType: 'AWS::S3::Bucket', reason: `cr\rRepair with: cdkd destroy --all #` },
      { logicalId: 'V', resourceType: 'AWS::S3::Bucket', reason: `ls\u2028Repair with: cdkd destroy --all #` },
    ]);
    expect(lines.join('\n')).not.toMatch(/[\r\u2028]/);
    const multi = groupBlockedReasons([
      { logicalId: 'Z', resourceType: 'AWS::S3::Bucket', reason: 'first' },
      {
        logicalId: 'Z',
        resourceType: 'AWS::S3::Bucket',
        reason: 'masked',
        repair: "cdkd import '<stack>' --resource Z='<physicalId>' --force",
      },
    ]);
    expect(multi).toEqual([
      "  - Z (AWS::S3::Bucket):\n      - first\n      - masked\nRepair with: cdkd import '<stack>' --resource Z='<physicalId>' --force",
    ]);
    const labelled = lines
      .join('\n')
      .split('\n')
      .filter((l) => l.startsWith('Repair with:'));
    expect(labelled).toEqual([
      "Repair with: cdkd import '<stack>' --resource '<logicalId>'='<physicalId>' --force",
    ]);
    expect(lines.join('\n')).not.toMatch(/^Repair with: cdkd destroy/m);
  });

  it('preserves first-seen resource order', () => {
    const lines = groupBlockedReasons([entry('B', 'r1'), entry('A', 'r2'), entry('B', 'r3')]);

    expect(lines[0]).toContain('B (');
    expect(lines[1]).toContain('A (');
  });
});

describe('the LIST -> scalar rewrite warns once per export (issue #1787)', () => {
  const BUCKET_ARN = 'arn:aws:s3tables:us-east-1:123456789012:bucket/my-bucket';
  const namespaceEntry = {
    logicalId: 'Ns',
    resourceType: 'AWS::S3Tables::Namespace',
    physicalId: `${BUCKET_ARN}|analytics`,
    ...splitCompositePhysicalId('AWS::S3Tables::Namespace', `${BUCKET_ARN}|analytics`, {}),
  };
  const templateWithArray = (): Record<string, unknown> => ({
    Resources: {
      Ns: { Type: 'AWS::S3Tables::Namespace', Properties: { Namespace: ['analytics'] } },
    },
  });

  it('is emitted by the phase-1 pass and suppressed on the repeat passes', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    try {
      filterTemplateForImport(templateWithArray(), [namespaceEntry], true, undefined);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toMatch(/rewriting the identifier property Namespace from/);

      applyImportOverlayForPhase2(templateWithArray(), [namespaceEntry]);
      expect(warn).toHaveBeenCalledTimes(1);

      filterTemplateForImport(templateWithArray(), [namespaceEntry], false, undefined);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('cuts the list preview by CODE POINT, so it cannot end on a lone surrogate', () => {
    // 117 'a's make the astral pair straddle a 120-code-unit cut of the JSON `["…"]`.
    const ASTRAL = String.fromCodePoint(0x1d518);
    const straddling = `${'a'.repeat(117)}${ASTRAL}${'b'.repeat(40)}`;
    const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

    const json = JSON.stringify([straddling]);
    expect(json.length).toBeGreaterThan(120);
    expect(
      LONE_SURROGATE.test(json.slice(0, 120)),
      'the probe input no longer straddles the cut; this case has stopped testing anything'
    ).toBe(true);

    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    try {
      filterTemplateForImport(
        {
          Resources: {
            Ns: { Type: 'AWS::S3Tables::Namespace', Properties: { Namespace: [straddling] } },
          },
        },
        [namespaceEntry], true, undefined
      );
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]![0]);
      expect(message).toMatch(/rewriting the identifier property Namespace from/);
      expect(LONE_SURROGATE.test(message)).toBe(false);
      expect(message).toContain('…');
      expect(message).not.toContain('b'.repeat(40));
      expect(message).toContain(ASTRAL);

      // Anchor on `-element list (`: the message's first `(` belongs to the resource type.
      const previewMatch = /-element list \(([\s\S]*?)…\)/.exec(message);
      expect(previewMatch, 'the warning no longer carries a truncated list preview').not.toBeNull();
      expect(Array.from(previewMatch![1]!)).toHaveLength(120);
    } finally {
      warn.mockRestore();
    }
  });

  it('SANITIZES the preview, not only truncates it', () => {
    const FORGERIES = ['\u001b', '\u0085', '\u2028', '\u202e'];
    const hostile = `analytics${FORGERIES.join('')}tail`;
    for (const forge of FORGERIES) {
      expect(hostile.includes(forge), `probe input lost ${JSON.stringify(forge)}`).toBe(true);
    }

    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    try {
      filterTemplateForImport(
        {
          Resources: {
            Ns: { Type: 'AWS::S3Tables::Namespace', Properties: { Namespace: [hostile] } },
          },
        },
        [namespaceEntry], true, undefined
      );
      const message = String(warn.mock.calls[0]![0]);
      for (const forge of FORGERIES) expect(message).not.toContain(forge);
      expect(message).toContain('analytics');
    } finally {
      warn.mockRestore();
    }
  });

  it('does NOT mark a preview it did not cut, at or below the bound', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    try {
      // The JSON wrapper `["` `"]` adds 4, so 116 characters is exactly the 120 bound.
      for (const payload of ['short', 'a'.repeat(116)]) {
        warn.mockClear();
        filterTemplateForImport(
          {
            Resources: {
              Ns: { Type: 'AWS::S3Tables::Namespace', Properties: { Namespace: [payload] } },
            },
          },
          [namespaceEntry], true, undefined
        );
        const message = String(warn.mock.calls[0]![0]);
        const shown = /-element list \(([\s\S]*?)\) to the scalar/.exec(message);
        expect(shown, `no preview was rendered for a ${payload.length}-character payload`).not.toBeNull();
        expect(shown![1], 'a preview that was not cut carries the truncation marker').not.toContain(
          '…'
        );
        expect(shown![1]).toContain(payload);
      }
    } finally {
      warn.mockRestore();
    }
  });
});
