---
description: SDK-provider ARN/URL attribute-coverage critic
paths:
  - 'scripts/gen-sdk-attr-coverage.ts'
  - 'tests/unit/scripts/gen-sdk-attr-coverage.test.ts'
  - 'docs/_generated/sdk-attr-coverage.json'
  - 'docs/_generated/sdk-attr-coverage.md'
---

# sdk-attr-coverage critic

`vp run gen:sdk-attr-coverage` builds the matrix; `vp run audit:sdk-attr-coverage:check` fails CI on drift AND on an unresolvable ARN / URL attribute ([#1187](https://github.com/go-to-k/cdkd/issues/1187)). Family: [layout-scripts.md](layout-scripts.md).

- **Why it matters**: a cross-resource `Fn::GetAtt` reads `resource.attributes[<CFnName>]` in `constructAttribute` (`deployment/intrinsic-resolver/getatt.ts`) and never calls `getAttribute`, so an ARN under a non-CFn key HARD-FAILS the resolver's shape guard.
- An `Arn` / `Url` / `ARN` / `URL` read-only attribute is a `gap` iff NEITHER cached NOR `constructAttribute`-handled NOR allow-listed. All four hard-fail the guard (#6268). "Handled" is per ATTRIBUTE: an explicit arm (`case '<Attr>':` or `attributeName === '<Attr>'`) in the type's block; a handler for the type whose `default:` falls to `guardedPhysicalIdFallback` does not count (the type-level rule hid `AWS::Logs::LogGroup` `LogGroupArn`). "Cached" is per TYPE and per write path (#8017): only keys in the bodies a type's `create` / `update` reach (helpers they call count; `import()`-only keys and other types' switch arms do not). A `case '<Attr>':` label in `getAttribute` is deliberately NOT collected.
- **`primaryIdentifier` is deliberately NOT consulted for a gap** (unlike `gen-enrichment-coverage.ts`, whose subject IS the CC path). It names the CC identifier, while every type here has a physical id minted by its own SDK provider, often a `|`-joined composite. Consulting it silently retires guards when AWS flips an identifier to an ARN. It IS read for `servedIdentifierAttributes`, the members the runtime fallback serves as the physical id: `--check` fails on a multi-member one or one missing from its shrink-only baseline (#8241).
- **`SDK_ATTR_ALLOW_LIST` is EMPTY, and that is its green state.** `classifyType` reads `cachedKeys` BEFORE the list, so an entry left behind after its gap is fixed goes inert while the matrix still shows a carve-out — delete it to verify. A new entry needs a rationale and an issue.
- Cache ONLY the ARN AWS returned — never a constructed ARN-shaped fallback, never an imported id (which may be a literal like `PendingConfirmation`, turning the resolver's loud refusal into a silent wrong value).
