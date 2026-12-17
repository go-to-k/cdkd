# codebuild-drift-readback

`cdkd drift` on an `AWS::CodeBuild::Project`'s webhook (`Triggers`) and
`Source.Auth` (issue [#8510](https://github.com/go-to-k/cdkd/issues/8510)),
with no real repository and no account-level connection.

## Resources

- **AWS::CodeBuild::Project**: a `GITHUB` source on a repository that does not
  exist, authenticated by `SECRETS_MANAGER` with the stack's first secret. It
  never builds.
- **AWS::SecretsManager::Secret** (two, generated values): the auth secret and
  the out-of-band swap target.
- **AWS::IAM::Role** / **AWS::IAM::Policy**: the build role and its read of both
  secrets, which `CreateProject` checks.

## What it verifies

| Phase | Out of band | Drift reports | `drift --revert` |
|---|---|---|---|
| 1 | nothing | nothing | - |
| 2 | `create-webhook --manual-creation` (never calls GitHub) | `Triggers.*` | deletes the webhook |
| 3 | `Source.Auth.Resource` set to the second secret | `Source.Auth.Resource` | restores the first secret |
| 4 | destroy | - | project and both secrets gone |

Drift must be clean after each revert. Before #8510 both members were declared
drift-unknown, so Phases 2 and 3 report nothing and the run fails there.
