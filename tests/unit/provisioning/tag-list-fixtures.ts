export const TAG_FIXTURE = {
  NEEDLE: 'issue3994-tag-needle',
  SECRET_REF: '{{resolve:secretsmanager:issue3994/tags:SecretString:k::}}',
} as const;

const { NEEDLE } = TAG_FIXTURE;

export const MALFORMED_TAGS: Array<[string, unknown]> = [
  ['a bare string', NEEDLE],
  ['an empty string', ''],
  ['a number', 7],
  ['false', false],
  ['an object', { Key: NEEDLE, Value: 'v' }],
  ['an entry that is a string', [NEEDLE]],
  ['an entry with no Key', [{ Value: NEEDLE }]],
  ['an entry with an empty Key', [{ Key: '', Value: NEEDLE }]],
  ['an entry with a numeric Key', [{ Key: 1, Value: NEEDLE }]],
  ['an entry with no Value', [{ Key: NEEDLE }]],
  ['an entry with a null Value', [{ Key: NEEDLE, Value: null }]],
  ['an entry with an object Value', [{ Key: NEEDLE, Value: { v: 1 } }]],
  ['an entry with a list Value', [{ Key: NEEDLE, Value: ['v'] }]],
  ['a null entry', [null]],
  ['a nested list entry', [[{ Key: NEEDLE, Value: 'v' }]]],
  ['a good entry beside a bad one', [{ Key: 'env', Value: 'dev' }, { Key: NEEDLE }]],
];

export const PROVIDER_MALFORMED_DESIRED: Array<[string, unknown]> = [
  ['a bare string', NEEDLE],
  ['an entry with no Value', [{ Key: 'env' }]],
  ['a secret-derived Key', [{ Key: TAG_FIXTURE.SECRET_REF, Value: 'v' }]],
];

export const PROVIDER_MALFORMED_RECORDED: Array<[string, unknown]> = [
  ['a bare string', NEEDLE],
  ['an entry with no Value', [{ Key: 'env' }]],
];
