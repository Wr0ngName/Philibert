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

## 0.32.9

- **Fixed:** a denied command shows "Rejected", not "Done", and Deny no longer shows an error banner.
- **New:** an optional reason beside Deny, passed on to Claude.
- **Fixed:** Stop closes the approval cards still open; their commands show "Not allowed".
- **Fixed:** a new approval card no longer takes the focus from a reason being typed.
- **New:** "Read anywhere without asking" in the shield menu; off, reads outside the project ask first.
- **Fixed:** in Settings, a long project list scrolls on its own, and the Advanced switch stays in sight.
