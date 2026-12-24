# cc-exclusive-filled-member

`AWS::Glue::Schema` takes `CheckpointVersion.VersionNumber` or
`CheckpointVersion.IsLatest`, never both, and AWS reads back both. Cloud Control
sends its read model back with an update, so AWS refuses every update of a
schema until cdkd sends it again without the member the template does not
declare. The refusal names one of the two members as the template spells it,
which is the declared one for a schema that declares `VersionNumber`
([#9180](https://github.com/go-to-k/cdkd/issues/9180)).

`verify.sh` deploys one schema of each kind, changes the compatibility of both
twice, changes it by hand, reverts it with `cdkd drift --revert`, and destroys
the stack.

About 3 minutes.
