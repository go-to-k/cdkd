- **A pool-wide Cognito UI customization deploys beside per-client ones** (issue
  [#9979](https://github.com/go-to-k/cdkd/issues/9979)). A stack with an
  `AWS::Cognito::UserPoolUICustomizationAttachment` for `ClientId: ALL` and
  another one for a client of the same pool failed every time, because cdkd
  created them at once and Cognito refuses a client's customization as already
  existing once the pool-wide one exists. The pool-wide one is now created after
  the per-client ones. An order the template declares is kept, and adding a
  client's customization to a pool that already has a pool-wide one is still
  refused, as in CloudFormation.
  Changed: `src/analyzer/{pool-default-edges,dag-builder}.ts`.
  Tests: `tests/unit/analyzer/pool-default-edges-9979{,-pbt}.test.ts`; integ
  `cognito-ui-customization`; model `specs/tla/pool-default`.
