import { describe, it, expect } from 'vite-plus/test';
import { diffSecurity } from '../../../src/analyzer/security-diff.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7804 (a recurrence of #6078 in the security diff): over every
 * combination of where a reference sits in a policy, how it is spelled,
 * whether its resource changes, and what else the statement does, a
 * known-after-deploy row
 *   - never prints the referenced resource's current id when that resource
 *     changes, and
 *   - keeps the broadening verdict the stale values gave (the CDK CLI's).
 */

const CURRENT = 'arn:aws:sqs:us-east-1:123456789012:CURRENTQ';
const OTHER = 'arn:aws:sqs:us-east-1:123456789012:OTHERQ';

type Form = { name: string; template: unknown; resolved: string };
const FORMS: Form[] = [
  { name: 'GetAtt', template: { 'Fn::GetAtt': ['X', 'Arn'] }, resolved: CURRENT },
  { name: 'Ref', template: { Ref: 'X' }, resolved: CURRENT },
  { name: 'Sub', template: { 'Fn::Sub': '${X.Arn}/*' }, resolved: `${CURRENT}/*` },
  {
    name: 'Join',
    template: { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['X', 'Arn'] }, '/k']] },
    resolved: `${CURRENT}/k`,
  },
];

type Slot = 'Resource' | 'ResourceList' | 'Principal' | 'Condition';
const SLOTS: Slot[] = ['Resource', 'ResourceList', 'Principal', 'Condition'];

/** A statement with `value` at `slot`; everything else literal. */
function statement(slot: Slot, value: unknown, action: string, effect = 'Allow') {
  const s: Record<string, unknown> = {
    Effect: effect,
    Action: action,
    Principal: { AWS: 'arn:aws:iam::123456789012:root' },
    Resource: 'arn:aws:sqs:us-east-1:123456789012:fixed',
  };
  if (slot === 'Resource') s['Resource'] = value;
  if (slot === 'ResourceList') s['Resource'] = ['arn:aws:sqs:us-east-1:123456789012:fixed', value];
  if (slot === 'Principal') s['Principal'] = { AWS: value };
  if (slot === 'Condition') s['Condition'] = { ArnEquals: { 'aws:SourceArn': value } };
  return s;
}

const doc = (...statements: unknown[]) => ({ Version: '2012-10-17', Statement: statements });

/** What else the policy does between the two sides. */
const EDITS = ['broaden', 'narrow', 'sibling-broadens', 'deny-removed'] as const;
type Edit = (typeof EDITS)[number];

function sides(edit: Edit, slot: Slot, oldRef: unknown, newRef: unknown) {
  const deny = statement('Resource', 'arn:aws:sqs:us-east-1:123456789012:fixed', 'sqs:Purge*', 'Deny');
  switch (edit) {
    case 'broaden':
      return [doc(statement(slot, oldRef, 'sqs:SendMessage')), doc(statement(slot, newRef, 'sqs:*'))];
    case 'narrow':
      return [doc(statement(slot, oldRef, 'sqs:*')), doc(statement(slot, newRef, 'sqs:SendMessage'))];
    case 'sibling-broadens':
      return [
        doc(statement(slot, oldRef, 'sqs:SendMessage')),
        doc(statement(slot, newRef, 'sqs:SendMessage'), statement('Resource', '*', 'sqs:ListQueues')),
      ];
    case 'deny-removed':
      return [doc(statement(slot, oldRef, 'sqs:SendMessage'), deny), doc(statement(slot, newRef, 'sqs:SendMessage'))];
  }
}

async function run(changes: ResourceChange[], before: Record<string, unknown>) {
  const records: Record<string, ResourceState> = {
    QP: { physicalId: 'p', resourceType: 'AWS::SQS::QueuePolicy', properties: before } as ResourceState,
  };
  return diffSecurity({ stackName: 'S', changes, records });
}

describe('security diff over references to a changing resource (go-to-k/cdkd#7804)', () => {
  const cases: Array<[string, Form, Slot, Edit, boolean, boolean]> = [];
  for (const form of FORMS)
    for (const slot of SLOTS)
      for (const edit of EDITS)
        for (const xChanges of [true, false])
          // The old side either held the same reference or another literal.
          for (const oldSameRef of [true, false])
            cases.push([
              `${form.name} in ${slot}, ${edit}, X ${xChanges ? 'replaced' : 'unchanged'}, old ${oldSameRef ? 'same ref' : 'other literal'}`,
              form,
              slot,
              edit,
              xChanges,
              oldSameRef,
            ]);

  it.each(cases)('%s', async (_name, form, slot, edit, xChanges, oldSameRef) => {
    const oldRefValue = oldSameRef ? form.resolved : OTHER;
    const [oldDoc, staleNewDoc] = sides(edit, slot, oldRefValue, form.resolved);
    const [, templateDoc] = sides(edit, slot, oldRefValue, form.template);
    const before = { Queues: ['q'], PolicyDocument: oldDoc };
    const row: PropertyChange = {
      path: 'PolicyDocument',
      oldValue: oldDoc,
      newValue: staleNewDoc,
      requiresReplacement: false,
    };
    const flagged: PropertyChange = { ...row, newValueKnownAfterDeploy: true, newValueTemplate: templateDoc };
    const x: ResourceChange = xChanges
      ? {
          logicalId: 'X',
          changeType: 'UPDATE',
          resourceType: 'AWS::SQS::Queue',
          propertyChanges: [{ path: 'QueueName', oldValue: 'a', newValue: 'b', requiresReplacement: true }],
        }
      : { logicalId: 'X', changeType: 'NO_CHANGE', resourceType: 'AWS::SQS::Queue' };
    const policy = (pc: PropertyChange): ResourceChange => ({
      logicalId: 'QP',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::QueuePolicy',
      currentProperties: before,
      propertyChanges: [pc],
    });

    const stale = await run([x, policy(row)], before);
    const fixed = await run([x, policy(flagged)], before);

    expect(fixed.broadening).toBe(stale.broadening);
    if (xChanges) {
      expect(fixed.rendered).not.toContain('CURRENTQ');
      // The statement holding the reference is itself a row exactly when it
      // changed: its action did, or its old side held another value.
      const refRowChanged = edit === 'broaden' || edit === 'narrow' || !oldSameRef;
      expect(fixed.rendered.includes('${X')).toBe(refRowChanged);
    } else {
      expect(fixed.rendered).toBe(stale.rendered);
    }
  });
});

describe('what the review of go-to-k/cdkd#7804 found', () => {
  const Q = 'arn:aws:sqs:us-east-1:123456789012:CURQ';
  const qReplaced: ResourceChange = {
    logicalId: 'Q',
    changeType: 'UPDATE',
    resourceType: 'AWS::SQS::Queue',
    propertyChanges: [{ path: 'QueueName', oldValue: 'a', newValue: 'b', requiresReplacement: true }],
  };
  const st = (action: string, resource: unknown) => ({
    Effect: 'Allow',
    Principal: { AWS: 'arn:aws:iam::123456789012:root' },
    Action: action,
    Resource: resource,
  });
  const policyRow = (oldDoc: unknown, newDoc: unknown, template: unknown): ResourceChange => ({
    logicalId: 'QP',
    changeType: 'UPDATE',
    resourceType: 'AWS::SQS::QueuePolicy',
    currentProperties: { Queues: ['u'], PolicyDocument: oldDoc },
    propertyChanges: [
      {
        path: 'PolicyDocument',
        oldValue: oldDoc,
        newValue: newDoc,
        newValueKnownAfterDeploy: true,
        newValueTemplate: template,
        requiresReplacement: false,
      },
    ],
  });
  const records = (oldDoc: unknown): Record<string, ResourceState> => ({
    QP: {
      physicalId: 'p',
      resourceType: 'AWS::SQS::QueuePolicy',
      properties: { Queues: ['u'], PolicyDocument: oldDoc },
    } as ResourceState,
  });

  // An `Fn::If` reading the replaced queue that resolved to a whole document
  // or statement list must neither hide the added Allow from the verdict nor
  // print a row the table cannot read.
  it.each(['document', 'statement list'])(
    'an Fn::If around the %s still broadens and prints readable rows',
    async (shape) => {
      const oldDoc = { Version: '2012-10-17', Statement: [st('sqs:SendMessage', Q)] };
      const newDoc = { Version: '2012-10-17', Statement: [st('sqs:SendMessage', Q), st('*', '*')] };
      const statements = [st('sqs:SendMessage', { 'Fn::GetAtt': ['Q', 'Arn'] }), st('*', '*')];
      const template =
        shape === 'document'
          ? { 'Fn::If': ['C', { Version: '2012-10-17', Statement: statements }, { Ref: 'AWS::NoValue' }] }
          : { Version: '2012-10-17', Statement: { 'Fn::If': ['C', statements, []] } };
      const result = await diffSecurity({
        stackName: 'S',
        changes: [qReplaced, policyRow(oldDoc, newDoc, template)],
        records: records(oldDoc),
      });
      expect(result.broadening).toBe(true);
      expect(result.rendered).not.toContain('Fn::If');
      expect(result.rendered).toMatch(/│ \+ │[^\n]*Allow[^\n]*│ \*/);
    }
  );

  it('an Fn::If around one statement still shows its reference as the intrinsic', async () => {
    const deny = { ...st('sqs:DeleteQueue', '*'), Effect: 'Deny' };
    const oldDoc = { Version: '2012-10-17', Statement: [deny] };
    const newDoc = { Version: '2012-10-17', Statement: [deny, st('sqs:*', Q)] };
    const template = {
      Version: '2012-10-17',
      Statement: [
        deny,
        { 'Fn::If': ['C', st('sqs:*', { 'Fn::GetAtt': ['Q', 'Arn'] }), { Ref: 'AWS::NoValue' }] },
      ],
    };
    const result = await diffSecurity({
      stackName: 'S',
      changes: [qReplaced, policyRow(oldDoc, newDoc, template)],
      records: records(oldDoc),
    });
    expect(result.broadening).toBe(true);
    expect(result.rendered).not.toContain('CURQ');
    expect(result.rendered).toContain('${Q.Arn}');
  });

  it('an Fn::If whose two branches share a shape keeps the resolved statement', async () => {
    const Y = 'arn:aws:sqs:us-east-1:123456789012:YQ';
    const oldDoc = { Version: '2012-10-17', Statement: [st('sqs:SendMessage', Y)] };
    const newDoc = { Version: '2012-10-17', Statement: [st('sqs:*', Y)] };
    const template = {
      Version: '2012-10-17',
      Statement: [
        {
          'Fn::If': [
            'C',
            st('sqs:*', { 'Fn::GetAtt': ['Q', 'Arn'] }),
            st('sqs:*', { 'Fn::GetAtt': ['Y', 'Arn'] }),
          ],
        },
      ],
    };
    const result = await diffSecurity({
      stackName: 'S',
      changes: [qReplaced, policyRow(oldDoc, newDoc, template)],
      records: records(oldDoc),
    });
    expect(result.rendered).toContain('YQ');
    expect(result.rendered).not.toContain('${Q.Arn}');
  });

  // The verdict reads the resolved values, never the display copies: here the
  // display shows `Effect` as an intrinsic, which the classifier cannot read as
  // Allow.
  it('the verdict is not taken from the display copies', async () => {
    const oldDoc = { Version: '2012-10-17', Statement: [st('sqs:SendMessage', 'arn:aws:sqs:::other')] };
    const newDoc = {
      Version: '2012-10-17',
      Statement: [st('sqs:SendMessage', 'arn:aws:sqs:::other'), st('sqs:*', '*')],
    };
    const template = {
      Version: '2012-10-17',
      Statement: [
        st('sqs:SendMessage', 'arn:aws:sqs:::other'),
        { ...st('sqs:*', '*'), Effect: { 'Fn::Select': [0, ['Allow', { Ref: 'Q' }]] } },
      ],
    };
    const result = await diffSecurity({
      stackName: 'S',
      changes: [qReplaced, policyRow(oldDoc, newDoc, template)],
      records: records(oldDoc),
    });
    expect(result.broadening).toBe(true);
  });

  // A literal equal to the stale value reads as the reference beside it, so
  // the table prints no row the verdict did not count.
  it('a literal equal to the stale ARN adds no table row', async () => {
    const oldDoc = { Version: '2012-10-17', Statement: [st('sqs:SendMessage', Q)] };
    const added = st('sqs:ListQueues', '*');
    const newDoc = {
      Version: '2012-10-17',
      Statement: [st('sqs:SendMessage', Q), st('sqs:SendMessage', Q), added],
    };
    const template = {
      Version: '2012-10-17',
      Statement: [
        st('sqs:SendMessage', Q),
        st('sqs:SendMessage', { 'Fn::GetAtt': ['Q', 'Arn'] }),
        added,
      ],
    };
    const result = await diffSecurity({
      stackName: 'S',
      changes: [qReplaced, policyRow(oldDoc, newDoc, template)],
      records: records(oldDoc),
    });
    expect(result.broadening).toBe(true);
    expect(result.rendered).toContain('sqs:ListQueues');
    expect(result.rendered).not.toContain('CURQ');
  });

  // The new side shown as an intrinsic must not stop the old side's earlier
  // secret (which the mask no longer knows) from being withheld.
  it('withholds the old secret when the new side is shown as an intrinsic', async () => {
    const OLD_SECRET = 'oldSecretValue123';
    const NEW_SECRET = 'newSecretValue456';
    const oldDoc = { Version: '2012-10-17', Statement: [st('sqs:SendMessage', `${Q}/${OLD_SECRET}`)] };
    const newDoc = { Version: '2012-10-17', Statement: [st('sqs:*', `${Q}/${NEW_SECRET}`)] };
    const template = {
      Version: '2012-10-17',
      Statement: [st('sqs:*', { 'Fn::Sub': '${Q.Arn}/${P}' })],
    };
    const result = await diffSecurity({
      stackName: 'S',
      changes: [qReplaced, policyRow(oldDoc, newDoc, template)],
      records: records(oldDoc),
      secretMask: () => (text: string) => text.split(NEW_SECRET).join('***'),
    });
    expect(result.broadening).toBe(true);
    expect(result.rendered).not.toContain(OLD_SECRET);
    expect(result.rendered).not.toContain(NEW_SECRET);
  });
});
