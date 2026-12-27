# Branchline design

This is a working developer dashboard. The primary surface is a cross-project queue. Its scope and filters sit directly above the work. The right column gives context with a 14-day activity chart and the most recent deployment attempts. On phones, the queue comes first, the header actions contract to icons, and navigation opens from the top bar.

Use Instrument Sans, a self-hosted variable face, with Geist Mono for commit IDs, file contents and commands. Headings run from 20 to 38 px and metadata from 14 to 17 px. Use tabular numerals for measurements and ages. Wrap urgent titles to two lines and let the inspector display the entire title. Type and whitespace establish hierarchy.

Use near-black text on white, a quiet sage navigation background and spruce for the selected view, passed checks and primary actions. Warm red and amber identify failures and requests. Provide explicit state names, focus indicators and text equivalents. Avoid colored project avatars, redundant status chips, nested cards, decorative graphs and motion that competes with the task.

A filter changes the visible list and its totals together. Changing the project on Overview scopes both columns. A run drawer opens with failed jobs expanded. A closing drawer returns to the initiating control. Search and creation dialogs use the same focus and dismissal behavior. Keep the last good data visible during refresh. Never replace a missing measurement with zero.

The initial reference was revised after the design review. The new layout draws on the [Taste Skill dashboard guide](https://www.tasteskill.dev/) and [Impeccable product UI guidance](https://impeccable.style/docs/). Measure the result with real long titles, sparse histories, all filter states and keyboard navigation. Check 320, 390, 768, 1024, 1280, 1440 and 1536 pixels and both color schemes.
