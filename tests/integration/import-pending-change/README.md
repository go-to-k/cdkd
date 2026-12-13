# import-pending-change

A plain `cdkd import --resource` of a resource AWS holds differently from the
template (issue [#8212](https://github.com/go-to-k/cdkd/issues/8212)).

Import used to record the template's properties, so `cdkd diff` showed no
change, `cdkd deploy` sent nothing, and `cdkd drift` compared against a
baseline read from the same AWS. It now records AWS's value for each property
that differs, so the change is the next `cdkd diff` / `cdkd deploy`.

## Configuration

- `PendingQueue`, an SQS queue with a fixed name
  (`cdkd-integ-import-pending-<region>`): visibility timeout 30 seconds by
  default, 45 with `CDKD_TEST_UPDATE=true`.
- `AnchorQueue`, which keeps the stack's state record while `PendingQueue` is
  orphaned.

## Flow

1. `cdkd deploy` without `CDKD_TEST_UPDATE` (30 seconds).
2. `cdkd state orphan --resource PendingQueue`: the queue stays in AWS.
3. `cdkd import --resource PendingQueue=<url> --yes` with
   `CDKD_TEST_UPDATE=true` (45 seconds). The run asserts the import names the
   queue and its property, and that state records 30, the value AWS holds.
4. `cdkd diff` shows `PendingQueue` as an UPDATE, and only that.
5. `cdkd deploy` applies it: AWS holds 45; the next diff is clean.
6. `cdkd destroy --force`; gone-probes for both queues and the state file.

Run with `/run-integ import-pending-change`.
