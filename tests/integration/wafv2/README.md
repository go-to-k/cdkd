# WAFv2 Example

WebACL deployment example for cdkd with rate limiting rule.

## Resources Created

- **WebACL** - Regional WAFv2 Web ACL with default allow action
- **Rate Limit Rule** - IP-based rate limiting rule (2000 requests) with block action

- **API Gateway stage** - a mock REST API the web ACL is associated with
- **Second WebACL** - `verify.sh` puts it on the stage outside cdkd

## Demonstrates

- WAFv2 SDK Provider
- WebACL creation with visibility config
- Rate-based rules with IP aggregation
- `Fn::GetAtt` for outputs (WebACL ARN, WebACL ID)
- Issue #2762: `DataProtectionConfig` and `OnSourceDDoSProtectionConfig` on the
  SDK route, read back from `GetWebACL` on create, update
  (`CDKD_TEST_WAF_UPDATE=true`) and removal (`CDKD_TEST_WAF_REMOVAL=true`).
  Two members are unit-tested only. `MonetizationConfig` needs account-level
  payment setup. For `ApplicationConfig`, AWS refuses arbitrary attribute names
  and publishes no allowed set. Measured 2026-10-30: the create was refused with
  a 400 `WAFInvalidParameterException` naming `ApplicationAttribute` on both the
  Cloud Control and SDK routes, and on three shapes sent directly with the AWS
  CLI.
- Issue #6986: `cdkd drift --revert` of an out-of-band default action flip on
  a web ACL that declares no `CustomResponseBodies` (the readback records `{}`,
  which `UpdateWebACL` refuses unless it is omitted).
- Issue #7731 (a functional check, not a regression pin): the update phase
  creates a `RegexPatternSet` and a new web ACL rule that references it in the
  same deploy. WAF can refuse an `UpdateWebACL` sent moments after the set is
  created with `WAFUnavailableEntityException` ("Retry your request"), which
  cdkd retries. The rule must reach the web ACL, the removal phase must delete
  the set again, and a NOTE counts the retries. Pre-fix cdkd passes this
  phase too, because Cloud Control reports the set's creation after AWS's
  window has closed, so the regression proof is the unit test
  `tests/unit/deployment/wafv2-unavailable-entity-retry-7731.test.ts`.
- Issue #9364: a web ACL put on the API stage outside cdkd is reported by
  `cdkd drift`. Cloud Control's read of the old association still succeeds and
  echoes the old web ACL.

## Run

```bash
AWS_REGION=us-east-1 STATE_BUCKET=<bucket> bash verify.sh
```

`verify.sh` deploys, asserts every phase against AWS, and destroys.
