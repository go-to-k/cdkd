---
description: when a code comment may exist, and how short it is
paths:
  - 'src/**'
  - 'scripts/**'
  - 'tests/**'
---

# Code comments

A comment earns its place only when a competent engineer, reading the code
without it, would make a WRONG change. Otherwise do not write it.

- **Write**: an external fact the code cannot show (an AWS / CloudFormation /
  CDK quirk) that makes the obvious simplification wrong; a constraint nothing
  enforces (ordering, must-stay-in-sync, concurrency, secrecy, deletion
  safety); a non-obvious unit, sentinel or format; a marker a checker reads.
- **Never write**: what the code, a name, a type or a message already says;
  history, issue / PR numbers, dates, measurements, how a bug was found;
  rejected alternatives or a defense of the design; callers, sibling sites, or
  the test covering it; section banners. That goes in the commit or PR body.
- **Length**: one line, two at most, present tense.
- Editing a function, delete the comments around it that fail this.
