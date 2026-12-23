# ivs-ad-configuration-name-replace

AWS keeps the name of an `AWS::IVS::AdConfiguration` when an update clears it,
so CloudFormation replaces the resource when `Name` is removed or set to an
empty string, and renames it in place
([#9004](https://github.com/go-to-k/cdkd/issues/9004)). cdkd used to send the
removal in place, and Cloud Control refused it (`NotUpdatable`).

`verify.sh` deploys a named ad configuration whose ARN an SSM parameter reads:

1. A rename keeps the ARN, and `cdkd diff` shows no replacement.
2. Removing `Name` in a deploy that then fails is rolled back: the recorded ad
   configuration has its name again and the parameter holds its ARN.
3. Removing `Name` replaces the ad configuration without
   `--force-stateful-recreation`, the parameter follows, the old one is gone.
4. Adding a name back is in place. Emptying it replaces again.
5. Destroy leaves nothing.

About 3 minutes.
