# kvs-import-source-replace

go-to-k/cdkd#8047: an `AWS::CloudFront::KeyValueStore` created with an
`ImportSource`, then deployed without it.

CloudFormation plans a replacement when `ImportSource` is added, changed or
removed (the registry schema leaves it mutable; the template reference says
"Updates are not supported"), and fails it because the store's required `Name`
is kept. cdkd used to send the removal as an in-place Cloud Control update that
AWS applied as a no-op (exit 0, the same store). It now plans the replacement,
which the stateful-type guard refuses before any AWS call.

## Phases

0. Create a throwaway S3 bucket holding the import object (outside the stack).
1. Deploy the store with `ImportSource`; record its Id.
2. Deploy without it (`CDKD_TEST_PHASE=drop`): the deploy must fail with the
   stateful replacement refusal naming `ImportSource` and the kept `Name`, and
   the store must keep its Id.
3. Destroy; the store and the state file are gone.

Run with `/run-integ kvs-import-source-replace`.
