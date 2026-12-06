# Sections tab text contrast — local Chromium, 2026-12-06

**done-limited** · Follow-up to [local browser acceptance](local-browser-acceptance.md), not a full Web accessibility or visual audit.

The actual `.app-tabs button[aria-pressed="true"]` uses the primary foreground on a light surface. On pointer hover the higher-specificity `button.primary:hover:not(:disabled)` replaced only that surface, giving blue on blue. The fix scopes a hover background override to selected section buttons; generic primary actions, inactive labels, existing keyboard focus outline, layout, and React state are unchanged.

The [browser regression](../../../tests/e2e/tab-contrast.spec.ts) drives actual pointer hover, keyboard Tab and Enter against the built app, asserts the pressed/focus pseudo-states, and measures computed text/background sRGB relative luminance with a 4.5:1 threshold for ordinary text. For transparent inactive buttons it measures against the opaque section strip. It also checks the keyboard focus outline is present and document width matches the viewport. The pre-pairing navigation is sufficient; no credentials, screenshot capture, game or external gates are needed.

| State | Before | After at 360×800, 768×1024 and 1024×900 |
| --- | ---: | ---: |
| Selected, including keyboard focus without hover | 5.08:1 | 5.08:1 |
| Selected hover, including simultaneous keyboard focus | **1.14:1** | **5.08:1** |
| Unselected idle, hover or keyboard focus | 8.80:1 | 8.80:1 |

Red: unchanged built Web, real Chromium test failed six threshold assertions (selected hover and selected hover + focus at all three sizes). Green: `npm run test:web` rebuilt Web and passed Web typechecking; `npx --no-install playwright test --config playwright.config.ts --workers=1` passed **4/4** in 14.1 s, including the three original control-flow checks and all 21 new measurements. `git diff --check` passed. Node 22.23.4 and existing cached Chromium only; keyboard and pointer events are Playwright page input, not injection into a real desktop or game.
