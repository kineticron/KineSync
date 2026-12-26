---
name: reproduce-first
description: Reproduce a KineSync bug with real input before editing and preserve before and after evidence.
---

Before editing, record the exact revision, input, settings, timestamp, viewport and observed failure. Find the user path in verify-kinesync/features/README.md. Run its real harness on the unchanged code and preserve the failing evidence outside the build target.

Write the expected visible or published behavior before the fix. If the Linux surface cannot reproduce a native-only issue, mark it NOT_RUN and name the device prerequisite. Do not replace a missing reproduction with source-text assertions, a mock of the code under test or a baseline generated from the proposed fix. For renderer layout use the Rust production scene and packet preparation, never change the Skia reference or add a WebView workaround.

After the root fix, repeat the identical input and commands. Preserve both observations and a behavioral regression. No reproduced failure means no claim that the original symptom is verified fixed.
