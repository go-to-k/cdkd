- **The stage of an `AWS::ApiGateway::Deployment` that declares `StageName` can now be updated** (issue [#9832](https://github.com/go-to-k/cdkd/issues/9832)):
  a change of `StageDescription` or `Description` failed with `StageName cannot be updated`. CloudFormation applies it. cdkd now sends it through API
  Gateway as CloudFormation does: every declared stage setting again, and the method settings, variables and tags the template took out removed. Any other
  setting it took out stays, with a warning. Such a change also points a stage that was moved to another deployment back to this one, with a warning; a
  change of `Description` alone leaves the stage alone, and `cdkd drift --revert` leaves a moved stage where it is. A removed `Description` becomes empty.
  Removing the whole `StageDescription` is no longer refused at plan time. A rollback, `cdkd rollback --revert-failed` and `cdkd drift --revert` go the
  same way. After a failed deploy, a rollback or the next deploy takes out only what cdkd recorded that it added and names what stays; a drift revert
  leaves that to the next deploy. A tag change that both sets and removes tags takes two calls. A changed,
  added or removed `StageName` is still refused, now before any call and with the way out: a new logical ID. So is any such change while `StageName` comes from a secret. A new deployment beside the old one, the
  usual CDK way to release an API, is unchanged. `cdkd drift` still cannot show a change of the stage. The deploy role needs `apigateway:GET`,
  `PATCH`, `PUT` and `DELETE` on the stage, its tags and the deployment. Files: `src/provisioning/cloud-control/deployment-stage.ts`, `service-steps.ts`,
  `src/provisioning/cc-write-only-removals.ts`. Tests: `tests/unit/provisioning/apigateway-deployment-stage-9832.test.ts`; integ `apigw-deployment-stage-update`.
