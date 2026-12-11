# Copilot review enforcement and legacy reconciliation

## Native ruleset

Live re-verification on December 6, 2026 found ruleset `25757630` active for the
default branch with an empty bypass list. It requires one approving review from
the last push, dismisses stale approvals, resolves review conversations, and
keeps the strict-up-to-date `validate` status from GitHub Actions. The required
review count was corrected from zero to one and `require_last_push_approval` from
false to true. The ruleset does not require the retired `copilot-review` context.

The owner manually disabled the privileged auto-merge workflow and removed all five ruleset bypass actors. The active default-branch ruleset requires one approval, dismisses stale approvals on reviewable pushes, requires resolved conversations, strict up-to-date validation and security/code-quality checks. Draft review requests are enabled; automatic reviews on each push are disabled. Batch changes and obtain an explicit Copilot approval for the exact final head before proposing a merge.

Live test PR #99: the previous approval for `3dbbabb` was dismissed after pushing `5fa9176`. At that head, the ready PR was observed blocked with green validation and security checks and no fresh approval. A later observation reported clean status and a matching approval before the branch was refreshed; the current review record now associates approval with `a0aa448bd1d331215befeebe0ddaa52fa0473888`, not `5fa9176`. Preserve this limitation: the historical blocked-to-clean observation is not independently reproducible from the current review record. The final merged head `a0aa448` has a recorded Copilot APPROVED review (6051254787) dated before its merge. No merge was attempted as part of the negative test. Native approval rules accept eligible reviewers generally; the exact Copilot reviewer policy still requires checking reviewer identity and commit before autonomous merge. Do not infer approval from a workflow completion or COMMENTED state.

PR #102 removes the disabled privileged workflow. Do not require its orphaned `copilot-review` status context or re-enable its script. Historical unit coverage is retained; the regression test asserts the workflow is absent. Existing owner-authorized native auto-merge registrations are independent and must be monitored against current-head approval and all required gates. Do not enable new auto-merge or merge/release/deploy without applicable authorization.

## Historical implementation (retired; not current operational instructions)

The repository-native workflow preserves its existing policy: an explicit, non-dismissed **APPROVED** Copilot review of the exact current head enables the `copilot-review` gate, and all remaining rules/checks still apply. A `COMMENTED` review, even on the exact head, is not approval and leaves the check pending; comments can contain changes requested. It may register squash auto-merge under the owner's configured policy, **only if the separate workflow is enabled and branch protections are correctly enforced**. It never invokes a direct merge operation.

GitHub has rejected `enablePullRequestAutoMerge` for an already clean PR with the exact single `UNPROCESSABLE` message `Pull request Pull request is in clean status`. The reconciliation now rereads the PR state/head, warns that the owner must perform the merge action if it is still the same open non-draft PR, and continues to other PRs. It does not retry that rejection, claim auto-merge was enabled, merge the PR, or weaken any review/check requirement. If the PR changed or closed, it records that observation instead.

Only that exact single-error response is handled this way. Permission failures, multiple/ambiguous errors and unrelated failures remain visible workflow errors. Existing bounded unstable-status retries retain their fresh-head and fresh-review checks. Clean status is not a new approval signal and does not replace checks or user acceptance.

This fixes the per-PR queue failure observed in workflow run 40641765175/job 122661301090. The workflow loads code from its trusted workflow revision; a PR changing this script cannot change the privileged workflow's current behavior before it is reviewed and merged. No workflow rerun, merge, deployment or policy activation is performed by the tests.

## November 2026 gate hardening
The `APPROVED`-only change addresses a policy defect where a `COMMENTED` review could previously pass the synthetic check and register auto-merge even when the comment asked for security changes. Regression tests verify explicit approval succeeds and a current-head changes-recommended comment cannot grant the check. This is source-level hardening only. Repository issue #81 uses the native one-approval/last-push rule rather than the retired `copilot-review` context: Copilot remains the required operational reviewer for autonomous work, while the native ruleset independently blocks any unapproved or stale head. The owner disabled the automatic merge workflow during review publication; this change does not enable it, publish other PRs, merge, deploy or relax any rule.
