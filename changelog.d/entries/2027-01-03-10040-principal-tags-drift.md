- **`cdkd drift` no longer reports the default mapping of a Cognito principal tag as drift** (issue
  [#10040](https://github.com/go-to-k/cdkd/issues/10040)). After an update of an
  `AWS::Cognito::IdentityPoolPrincipalTag` from a custom mapping to `UseDefaults: true`, Cognito fills
  in `PrincipalTags` itself. cdkd took the property for the resource's own tags, because its name ends
  in `Tags`, and so kept the two members out of the drift baseline: every later `cdkd drift` exited 1.
  It is now compared as the plain map it is; a member added to the mapping outside cdkd is still
  reported.
  Changed: `src/utils/tag-list-key.ts`. Tests:
  `tests/unit/deployment/principal-tags-baseline-10040.test.ts`; integ `cognito-identity-pool`.
