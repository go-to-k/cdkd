# Drift of a stack with many resources

`cdkd drift` reads several resources from AWS at once (#10020). This fixture
checks that the reading is fast and that it leaves no resource out.

- Stack `CdkdDriftManyResourcesExample`: 120 SSM parameters under
  `/cdkd-integ-drift-many/` and 12 SES templates
  `cdkd-integ-drift-many-<n>`. SES answers about one template request a
  second, so reads sent at once are throttled and have to be sent again.

`verify.sh` deploys the stack and requires `cdkd drift --json` to report all
132 resources clean, none not compared, within 35 seconds (one read at a time
takes longer). It then edits two parameters by hand: drift must report those
two and only those, and `cdkd drift --revert --yes` must put them back. It
destroys the stack and checks that the parameters, the templates and the state
are gone.
