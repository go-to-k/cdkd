# rollback-masked-user-data

A failed `--no-rollback` deploy changes two launch templates only inside
`UserData`, which state masks whole because it reads a `NoEcho` parameter.
Both records then compare equal, and `cdkd rollback` once reported them as
already reverted while AWS kept the failed deploy's user data (#9691).

It must fail with `ROLLBACK_REDACTED_BASELINE`, send nothing and keep the
journal, on a re-run too. The original template then restores both.
