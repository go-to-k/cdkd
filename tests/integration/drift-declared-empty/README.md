# Drift: a declared empty value AWS leaves out

Covers [#10023](https://github.com/go-to-k/cdkd/issues/10023). Every resource of
`CdkdDriftDeclaredEmpty` declares a value that reads back as absent (`Tags: []`,
`KmsKeyArn: ''`, `LifecyclePolicy: {}`), as AWS's default (`EncryptionKey: ''`) or
in AWS's own spelling (`RuleAction: ALLOW`).

`verify.sh`:

1. deploys with `--no-rollback`; the last queue is refused once the others exist;
2. corrects the queue and deploys: the records take their snapshots now;
3. requires `cdkd drift` to exit 0, against those snapshots, against snapshots
   holding the declared values (as an older cdkd wrote them) and against none;
4. removes an environment variable set to `''`, tags the user and adds a
   filter policy by hand: drift names exactly those three, and `--revert`
   restores them;
5. destroys the stack and checks that the state and the named resources are gone.
