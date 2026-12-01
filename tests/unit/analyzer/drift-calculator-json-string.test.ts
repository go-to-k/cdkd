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

  it('does not equate a JSON document with the same content in a different type', () => {
    expect(calculateResourceDrift({ V: '{"a":1}' }, { V: '{"a":"1"}' })).toHaveLength(1);
    expect(calculateResourceDrift({ V: '{"a":1}' }, { V: { a: 1 } })).toHaveLength(1);
  });
});
