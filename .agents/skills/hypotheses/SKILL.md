---
name: hypotheses
description: Keep KineSync debugging to one falsifiable hypothesis and about three experiments per thread.
---

Use one falsifiable hypothesis per investigation thread. Record the symptom, first suspected incorrect state, predicted observation and smallest real experiment before changing anything.

Keep an experiment ledger with command, commit, input, expected, observed and conclusion. Separate observations from inferences. After roughly three experiments, summarize what was ruled out and report the blocker or choose a new hypothesis explicitly. Do not pile independent speculative changes into one patch.

Prefer Rust root fixes. A frame-time workaround that hides the symptom while adding allocation, preparation or offscreen work is not success. Preserve album smoothness and bound preparation. Software Vulkan can establish correctness, not mobile frame budgets.
