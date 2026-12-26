<!-- A PR that touches the check scripts, the exception lists or .github says so at the top of its description; its reviewer runs the checks taken from dev, not the PR's version -->

## Intent

<!-- One coherent outcome. Link an existing issue or stack when applicable. -->

## yalc reuse

| Component | Used? | Reason and evidence (`file:line`) |
| --- | --- | --- |
| | | |

## Consumers verified

<!-- Name the real consumers you checked, including the simplest one. For each, describe how you checked it and what you observed. -->

## Risk and compatibility

<!-- Cover public API, data, security, concurrency, migration, and rollout impact. Use "none" only after checking. -->

## Validation evidence

- [ ] Focused tests for the changed behavior passed
- [ ] `npm run ci:checks` passed on this exact head
- [ ] Documentation was updated, or the absence of a documentation impact is explained

Commands and results:

```text
Add exact commands and final results here.
```

## Independent review

- [ ] Reviewer is neither the author nor the latest pusher
- [ ] Reviewer inspected the current diff and affected contracts
- [ ] Correctness, failure/concurrency paths, compatibility, security/data handling, tests, docs, and migration/rollout impact were assessed
- [ ] All blocking findings and review conversations are resolved on the current head

Reviewer evidence:

<!-- Link the review report. It answers every principle and affected surface in .github/review-contract.json. -->
