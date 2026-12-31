# custom-resource-failed-create

A custom resource whose `Create` makes something in AWS and then fails
([#9792](https://github.com/go-to-k/cdkd/issues/9792)). CloudFormation always
sends the handler a `Delete` for it.

## Flow

1. Deploy the handler alone.
2. For each way a `Create` can fail (`FAILED` with a physical id, `FAILED`
   without one, an exception): the deploy fails and its rollback sends the
   `Delete`, with the handler's id or a generated one.
3. `--no-rollback`, then `cdkd rollback --revert-failed` sends it.
4. `--no-rollback`, then a deploy whose `Create` succeeds: the `Delete` comes
   before the new `Create`, so what the new one made stays.
5. `--no-rollback`, then a deploy without the resource and its handler: the
   `Delete` comes before the handler is deleted.
6. `--no-rollback`, then `cdkd destroy` sends it before it deletes the handler.

Every `Delete` must carry the `StackId`, the typed `Items` and the `Token` of
its `Create`. `Token` reads a `NoEcho` parameter, except where cdkd cannot read
the value again: before `cdkd rollback`, and before the resource is dropped.
