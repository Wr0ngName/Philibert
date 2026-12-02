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

## 0.32.6

- **New:** commands run sandboxed, in the allowed folders and sites only. Linux needs bubblewrap and socat.
- **New:** one list of folders Claude may change; a sandboxed command asks before reaching a new site.
- **New:** "Edit without asking" switch, and every permission in force listed, in the shield menu.
- **New:** approval card with Deny, Allow, and a menu saying exactly what each option allows.
- **New:** "Advanced settings" switch: everyday settings shown, the rest and the Tools tab once on.
- **New:** dictation language picked by name; its model downloads on Save, and unused ones are deleted.
- **New:** each discussion keeps its own unsent text and images when you switch to another.
- **Changed:** discussions are archived after 2 weeks by default, while they can still be brought back.
- **Fixed:** removing a permission really removes it; "Allow for this session" allows only what it names.
- **Fixed:** a site allowed for the project is not asked again; a network ask no longer outlives its command.
- **Fixed:** an allowed command reads Running while it runs, not Done; the running-discussions count is orange.
- **Updated:** Claude Code 2.1.332.
