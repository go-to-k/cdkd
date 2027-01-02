# nested-stack-many

Integration test for [#10038](https://github.com/go-to-k/cdkd/issues/10038): after a deploy, the
rollback journals of nested stacks that do not contain each other are cleared at the same time.

## Fixture

`CdkdNestedStackMany` (`lib/nested-stack-many-stack.ts`) has 30 nested stacks with one SSM parameter
each; the first holds one more nested stack.

- v1 (default): every value is `v1`.
- v2 (`NESTED_MANY_FAIL=true`): every value changes, and a last parameter breaks its own
  `AllowedPattern`, so the deploy fails after every nested stack was updated.

## Automated run (`verify.sh`)

Env: `AWS_REGION` (default `us-east-1`), `STATE_BUCKET` (required).

1. Deploy v1.
2. Deploy v1 again. Assert that all 31 journals are cleared, the inner nested stack's before the one
   that holds it, within 45 s (one at a time they take over 60 s).
3. Deploy v2 with `--no-rollback` and assert that every nested stack kept a journal. Deploy v1 and
   assert that the values are back and no nested stack's journal is left.
4. Deploy v2 and assert that the automatic rollback restores every value and leaves no
   nested stack's journal, and that `cdkd diff` reports nothing.
5. Destroy and assert that no parameter and no state record is left.
