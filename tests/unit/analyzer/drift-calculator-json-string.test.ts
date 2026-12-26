import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

// go-to-k/cdkd#7496: a property carried as a JSON string is compared by its
// content, as CloudFormation's drift detection does (measured on an
// AWS::ECR::RepositoryCreationTemplate LifecyclePolicy, hunt r170612149).
const policy = JSON.stringify({
  rules: [
    {
      rulePriority: 1,
      selection: { tagStatus: 'any', countType: 'imageCountMoreThan', countNumber: 5 },
      action: { type: 'expire' },
    },
  ],
});
const reformatted =
  '{ "rules" : [ { "rulePriority": 1, "selection": { "tagStatus":"any", ' +
  '"countType":"imageCountMoreThan", "countNumber": 5 }, "action": {"type":"expire"} } ] }';

describe('calculateResourceDrift — JSON-string content (issue #7496)', () => {
  it.each([
    ['json', '{"a":[1,"t"]}'],
    ['yaml', 'a:\n  - 1\n  - t\n'],
  ])('compares a %s text with an object on either side', (_name, text) => {
    const parsed = { a: [1, 't'] };
    expect(calculateResourceDrift({ D: text }, { D: parsed })).toEqual([]);
    expect(calculateResourceDrift({ D: parsed }, { D: text })).toEqual([]);
    expect(calculateResourceDrift({ D: text }, { D: { a: [1, 'u'] } })).toHaveLength(1);
    expect(calculateResourceDrift({ D: { a: [1, 'u'] } }, { D: text })).toHaveLength(1);
    const own = { D: 'a: &x\n  b: *x\n' };
    expect(calculateResourceDrift(own, { D: parsed })).toHaveLength(1);
    expect(calculateResourceDrift({ D: `${text}*` }, { D: parsed })).toHaveLength(1);
  });

  it('reports no drift when the live JSON string differs only in whitespace', () => {
    expect(
      calculateResourceDrift({ LifecyclePolicy: policy }, { LifecyclePolicy: reformatted })
    ).toEqual([]);
  });

  it('reports no drift when the live JSON string orders object keys differently', () => {
    const reordered = JSON.stringify({
      rules: [
        {
          action: { type: 'expire' },
          selection: { countNumber: 5, countType: 'imageCountMoreThan', tagStatus: 'any' },
          rulePriority: 1,
        },
      ],
    });
    expect(
      calculateResourceDrift({ LifecyclePolicy: policy }, { LifecyclePolicy: reordered })
    ).toEqual([]);
  });

  it('still reports a change of content, with both original strings', () => {
    const changed = policy.replace('"countNumber":5', '"countNumber":50');
    expect(calculateResourceDrift({ LifecyclePolicy: policy }, { LifecyclePolicy: changed })).toEqual(
      [{ path: 'LifecyclePolicy', stateValue: policy, awsValue: changed }]
    );
  });

  it('still reports a reordered JSON array', () => {
    const state = JSON.stringify(['a', 'b']);
    const aws = JSON.stringify(['b', 'a']);
    expect(calculateResourceDrift({ Doc: state }, { Doc: aws })).toEqual([
      { path: 'Doc', stateValue: state, awsValue: aws },
    ]);
  });

  it('compares JSON strings inside nested objects and arrays by content', () => {
    const state = { Outer: { Items: [{ Doc: '{"a":1,"b":[1,2]}' }] } };
    const aws = { Outer: { Items: [{ Doc: '{ "b": [1, 2], "a": 1 }' }] } };
    expect(calculateResourceDrift(state, aws)).toEqual([]);
  });

  it('keeps the exact comparison for strings that are not a JSON object or array', () => {
    // A JSON scalar spelling and plain text differing in whitespace stay drift.
    expect(calculateResourceDrift({ V: '5' }, { V: ' 5' })).toHaveLength(1);
    expect(calculateResourceDrift({ V: 'a b' }, { V: 'a  b' })).toHaveLength(1);
    // Text that only starts like JSON but does not parse.
    expect(calculateResourceDrift({ V: '{not json' }, { V: '{not  json' })).toHaveLength(1);
  });

  it('keeps the exact comparison for a document holding an integer JSON.parse would round', () => {
    // Both parse to 12345678901234567000; the texts differ in a real digit.
    expect(
      calculateResourceDrift({ V: '{"n":12345678901234567890}' }, { V: '{"n":12345678901234567891}' })
    ).toHaveLength(1);
    // Both overflow to Infinity, and both underflow to 0.
    expect(calculateResourceDrift({ V: '{"n":1e400}' }, { V: '{"n":2e400}' })).toHaveLength(1);
    expect(calculateResourceDrift({ V: '{"n":1e-400}' }, { V: '{"n":2e-400}' })).toHaveLength(1);
  });

  it('does not equate a JSON document whose leaf changed type', () => {
    expect(calculateResourceDrift({ V: '{"a":1}' }, { V: '{"a":"1"}' })).toHaveLength(1);
    expect(calculateResourceDrift({ V: '{"a":1}' }, { V: { a: '1' } })).toHaveLength(1);
  });
});

// go-to-k/cdkd#7878: a `[string, object]` property (ECS `HookDetails`) spelled
// as a JSON string in the template is stored by AWS as the parsed document
// (CloudFormation A/B, us-east-1 2026-12-08: template '{"a":"b"}', live
// `hookDetails: {"a": "b"}`), so the string and the object are one value.
describe('calculateResourceDrift — JSON string vs document (issue #7878)', () => {
  const cases: Array<[string, string, unknown]> = [
    ['flat object', '{"a":"b"}', { a: 'b' }],
    ['reordered keys and whitespace', '{ "b": [1, 2], "a": {"x": true} }', { a: { x: true }, b: [1, 2] }],
    ['array document', '[1,{"k":"v"}]', [1, { k: 'v' }]],
    ['IAM-shaped document', '{"Statement":[{"Effect":"Allow","Action":"s3:GetObject"}]}', {
      Statement: [{ Effect: 'Allow', Action: 's3:GetObject' }],
    }],
  ];
  for (const [name, text, doc] of cases) {
    it(`state string vs live document is no drift: ${name}`, () => {
      expect(calculateResourceDrift({ V: text }, { V: doc })).toEqual([]);
      expect(calculateResourceDrift({ O: [{ V: text }] }, { O: [{ V: doc }] })).toEqual([]);
    });
    it(`state document vs live string is no drift: ${name}`, () => {
      expect(calculateResourceDrift({ V: doc }, { V: text })).toEqual([]);
    });
  }

  it('still reports a content change across the two spellings', () => {
    expect(calculateResourceDrift({ V: '{"a":"b"}' }, { V: { a: 'c' } })).toEqual([
      { path: 'V', stateValue: '{"a":"b"}', awsValue: { a: 'c' } },
    ]);
    expect(calculateResourceDrift({ V: { a: 'b' } }, { V: '{"a":"b","x":1}' })).toHaveLength(1);
    expect(calculateResourceDrift({ V: '[1,2]' }, { V: [2, 1] })).toHaveLength(1);
  });

  it('keeps a string that is not a JSON document distinct from any object', () => {
    expect(calculateResourceDrift({ V: '{not json' }, { V: {} })).toHaveLength(1);
    expect(calculateResourceDrift({ V: 'plain' }, { V: { plain: true } })).toHaveLength(1);
    // A digit run JSON.parse would round keeps the exact comparison.
    expect(
      calculateResourceDrift({ V: '{"n":12345678901234567891}' }, { V: { n: 12345678901234567000 } })
    ).toHaveLength(1);
  });
});
