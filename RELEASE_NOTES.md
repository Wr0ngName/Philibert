# What's new in Philibert

What the release being prepared changes for the people who use it, in plain
words, so an update can be planned. Shown in the app when the update is
offered, and at the top of the release's page, which also lists every change
it is made of (git-cliff, cliff.toml).

The release being prepared only, under its version's heading: replace the
section when starting the next version, before its first candidate, which
shows it too. Earlier notes are in this file at their tag
(`git show v0.31.0:RELEASE_NOTES.md`). Each bullet on one line: the app shows
a line break inside a bullet as one.

## 0.32.5

- **New: shell commands run in a sandbox**: in a sandboxed discussion, Claude's Bash and PowerShell commands can change files only inside the discussion's folder (and the folders you add in Settings), and reach only the sites you allow — the operating system enforces it. New discussions start sandboxed. On Windows the sandbox can be used only once it is set up, and Claude Code offers it only where it turns its still-experimental Windows sandbox on: until then discussions run unsandboxed, and the sandbox switches are off and cannot be turned on; where it is offered, the permissions menu (the shield) and Settings → Discussions have a "Set up the sandbox" button, and Windows asks for administrator permission once. Each discussion can leave the sandbox with the switch in its permissions menu (the shield), which turns red while it is out. On Linux the sandbox needs bubblewrap and socat installed; a discussion that cannot start its sandbox says so instead of running unsandboxed.
- **New: the approval card says how a command will run**: sandboxed (only this folder) or not (anything your account can, anywhere on this computer). Allowing every command of a shell from a discussion running unsandboxed — for the session, or saved for the project or everywhere — takes a second click, which says what is at risk. From a sandboxed discussion it takes one, its commands staying in the sandbox — unless it is saved for the project or everywhere and reaches discussions that are not sandboxed, or new ones start unsandboxed: then it asks, and says how many. Taking a discussion out of the sandbox, or starting new discussions unsandboxed (Settings → Discussions), while a shell is allowed whole asks first, and says which commands would then run without asking.
- **New: sites a sandboxed command asks for**: a command wanting to reach a new host asks "Network access: <host>", and can be allowed once, for the session or for the project — that host, or all network access, which lets commands and web fetches reach any site and takes a second click. Settings → Discussions lists the sites allowed without asking (`*` for every site), and other folders sandboxed commands may write to, for every project; a project's settings page can add its own, which only that project's discussions get. A sandboxed discussion can always write in its own folder and in folders granted to it.
- **Updated: Claude Code 2.1.332** (was 2.1.280), with its SDK. One change shows: once a discussion is compacted, it follows the instructions and system prompt set when it was compacted, whether or not recent messages were kept; the banner about a discussion still on its old instructions now goes away after any compaction.
- **Fixed: "Allow for this session" allowed more than it said**: allowing one command for the session let every command of that tool run without asking, and revoking a session permission left it in force until the discussion restarted. A session permission now allows exactly what it names, and revoking it takes effect at once. Shell commands also offer "Allow this exact command this session".
- **Fixed: an approval button wrote out a whole command**: when Claude asked to run a command line holding a `*` of its own (a search pattern such as `[^/]*\.md$`), the option allowing only that command in the project wrote the command out again in full. It now reads "Allow this command of the line in project", as for any other command line.
