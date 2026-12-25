# aps-workspace-late-default

About 20-30 seconds after an `AWS::APS::Workspace` is created, AWS sets
`WorkspaceConfiguration.OutOfOrderTimeWindowInSeconds` and
`RuleQueryOffsetInSeconds` from 0 to 60. The deploy's drift baseline holds
the 0 it read. The template declares neither setting.

`verify.sh`:

1. deploys the workspace and checks that the baseline recorded 0 (else the
   arm exercises nothing);
2. waits for AWS to apply 60, then expects `cdkd drift` clean (#9273);
3. sets the out-of-order window to 120 out of band, expects drift on the
   workspace, runs `drift --revert` and expects AWS to read 60, not 0;
4. destroys the stack and checks the workspace and the state are gone.

Run with `/run-integ aps-workspace-late-default`.
