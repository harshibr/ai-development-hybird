---
name: review
description: Independent code review and specification verification of the active task. Builds a review pack (approved spec + diff + recorded test evidence) and gets a verdict from the read-only reviewer agent. Use after verification passed.
disable-model-invocation: true
allowed-tools: Read Grep Glob Agent Bash(node scripts/aidev.js *)
---
# Independent review

1. Precondition: `node scripts/aidev.js status` shows stage `review` (verify passed; if the code changed afterwards, verify again).
2. `node scripts/aidev.js review-pack` writes `.aidev/tasks/<id>/review-pack.md` (spec, plan, diff, evidence summary; NOT the developer's reasoning) and prints the code fingerprint.
3. Spawn the `reviewer` agent. Give it only the pack path. Do not summarise or defend the implementation to it.
4. Save its JSON verdict exactly: `node scripts/aidev.js save review <<'EOF'` ... `EOF`. The CLI rejects a verdict whose fingerprint is not the current code or that approves with blocker/high findings.
5. `changes_requested`: give the findings to the developer agent, then run verify and review again with a fresh reviewer. `approve`: `node scripts/aidev.js advance`.
