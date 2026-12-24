export const key = (name: string) => [{ AttributeName: name, KeyType: 'HASH' }];

export const CASES_9113 = [
  {
    type: 'AWS::DynamoDB::GlobalTable',
    property: 'KeySchema',
    evidence: 'KeySchema',
    before: { KeySchema: key('a'), BillingMode: 'PAY_PER_REQUEST' },
    after: { KeySchema: key('b'), BillingMode: 'PAY_PER_REQUEST' },
    stateful: true,
    liftedByReplace: true,
  },
  {
    type: 'AWS::DynamoDB::GlobalTable',
    property: 'LocalSecondaryIndexes',
    evidence: undefined,
    before: { KeySchema: key('a') },
    after: { KeySchema: key('a'), LocalSecondaryIndexes: [{ IndexName: 'i', KeySchema: key('a') }] },
    stateful: true,
    liftedByReplace: true,
  },
  ...(
    [
      ['UsernameAttributes', undefined, ['email']],
      ['AliasAttributes', ['email'], ['phone_number']],
      ['UsernameConfiguration', { CaseSensitive: true }, { CaseSensitive: false }],
      ['Schema', [{ Name: 'c', AttributeDataType: 'String' }], [{ Name: 'c', AttributeDataType: 'Number' }]],
    ] as const
  ).map(([property, a, b]) => ({
    type: 'AWS::Cognito::UserPool',
    property,
    evidence: undefined,
    before: { UserPoolName: 'n', ...(a !== undefined && { [property]: a }) },
    after: { UserPoolName: 'n', [property]: b },
    stateful: true,
    liftedByReplace: true,
  })),
  {
    type: 'AWS::AppSync::GraphQLSchema',
    property: 'ApiId',
    evidence: 'ApiId',
    before: { ApiId: 'one', Definition: 'x' },
    after: { ApiId: 'two', Definition: 'x' },
    stateful: false,
    liftedByReplace: true,
  },
  {
    type: 'AWS::Glue::Database',
    property: 'CatalogId',
    evidence: 'CatalogId',
    before: { CatalogId: '111111111111', DatabaseInput: { Name: 'p' } },
    after: { CatalogId: '222222222222', DatabaseInput: { Name: 'p' } },
    stateful: true,
    liftedByReplace: true,
  },
  {
    type: 'AWS::Glue::Database',
    property: 'DatabaseInput',
    evidence: 'DatabaseInput.Name',
    before: { CatalogId: '111111111111', DatabaseInput: { Name: 'p' } },
    after: { CatalogId: '111111111111', DatabaseInput: { Name: 'e' } },
    stateful: true,
    liftedByReplace: true,
  },
  {
    type: 'AWS::Lambda::Function',
    property: 'AcceleratorConfig',
    evidence: 'AcceleratorConfig',
    before: { AcceleratorConfig: { AcceleratorMemorySize: 1 }, Role: 'r' },
    after: { Role: 'r' },
    stateful: false,
    liftedByReplace: false,
  },
];
