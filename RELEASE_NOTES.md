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

## 0.32.8

- **Fixed:** after Stop, a discussion answering a message sent during the turn shows as active until the answer ends.
- **Fixed:** Stop no longer shows an error message, nor an error notification.
- **Fixed:** closing Philibert no longer installs a downloaded update in the background; the banner's button does.
- **Changed:** the update banner's "Restart Now" button is now "Install update".
- **Fixed:** an update downloaded but not installed is offered ready to install at the next start, not downloaded again.
