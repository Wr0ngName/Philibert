# What's new in Philibert

What the release being prepared changes for the people who use it, in plain
words, so an update can be planned. Shown in the app when the update is
offered, and at the top of the release's page, which also lists every change
it is made of (git-cliff, cliff.toml).

A short recap, not a story: one line per change, saying what changed for
the user, in at most 120 characters, and at most 12 lines in all (the
release check refuses more: scripts/release-notes.mjs). How it was found,
why, and how it works belong in the commits, which the release page lists.

The release being prepared only, under its version's heading: replace the
section when starting the next version, before its first candidate, which
shows it too. Earlier notes are in this file at their tag
(`git show v0.31.0:RELEASE_NOTES.md`). Each bullet on one line: the app shows
a line break inside a bullet as one.

## 0.32.11

- **New:** Claude Opus 5.6 and Sonnet 5.6 in the model menu; the versions before them can still be picked.
- **New:** reasoning effort can be chosen on older model versions too, with the levels each one takes.
- **Changed:** Claude Code is now 2.1.356; it may ask permission for more shell commands than before.
- **Fixed:** the Extended Thinking switch is locked on models that always think, instead of doing nothing.
- **Fixed:** the model menu's submenus are no longer cut off in a small window.
- **Fixed:** settings now say when commands can't write to a listed folder because Claude Code protects it.
