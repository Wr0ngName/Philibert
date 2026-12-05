# Philibert

A user-friendly desktop application that brings the power of Claude Code to non-technical users.

## Overview

Philibert wraps the official [@anthropic-ai/claude-code](https://www.npmjs.com/package/@anthropic-ai/claude-code) CLI in a clean, intuitive graphical interface. No terminal required, no Node.js installation needed - just download, install, and start coding with Claude.

## Features

- **Zero Setup**: Single installer includes Node.js runtime and all dependencies
- **Visual Chat Interface**: Clean, modern UI for conversing with Claude
- **File Operations Made Easy**: See file changes before approving them with visual diffs
- **Action Approval**: Click buttons instead of typing "yes/no" for approvals
- **Project Management**: Pick working directories with file browser, not terminal commands
- **Conversation History**: Save and resume past coding sessions
- **Auto-Updates**: Stay current with automatic updates via GitLab Releases
- **Cross-Platform**: Works on Windows, macOS, and Linux

## Tech Stack

- **Electron 40+** - Desktop application framework
- **Vue 3 + TypeScript** - Modern, reactive UI
- **Tailwind CSS** - Utility-first styling
- **Electron Forge** - Build and packaging pipeline
- **@anthropic-ai/claude-code** - Official Claude Code CLI

## Project Status

**Current Phase**: Planning  
See [plan.md](./plan.md) for detailed implementation roadmap.

## Development Roadmap

### Phase 1: Foundation (2-3 days)
- Set up Electron + Vue project structure
- Create basic chat UI
- Configure development environment

### Phase 2: Claude Integration (3-4 days)
- Connect to Anthropic API
- Implement message streaming
- Add settings panel for API key

### Phase 3: File Operations (4-5 days)
- Build file tree browser
- Create diff viewer for file changes
- Implement action approval workflow

### Phase 4: Polish (3-4 days)
- Add conversation history
- Improve error handling
- Optimize performance

### Phase 5: Distribution (3-4 days)
- Create installers for all platforms
- Set up auto-update system
- Test on clean machines

**Total Estimated Time**: 15-20 days for MVP

## Installation (Future)

### Windows
Download `Philibert-Setup.exe` from [Releases](https://dev.web.wr0ng.name/wrongname/philibert/-/releases) and run the installer.

### macOS
Download `Philibert.dmg` from [Releases](https://dev.web.wr0ng.name/wrongname/philibert/-/releases), open it, and drag the app to Applications.

### Linux
Download your preferred package:
- `.deb` for Debian/Ubuntu: `sudo dpkg -i philibert_1.0.0_amd64.deb`
- `.rpm` for Fedora/RHEL: `sudo rpm -i philibert-1.0.0.x86_64.rpm`
- `.AppImage` for universal: `chmod +x Philibert-1.0.0.AppImage && ./Philibert-1.0.0.AppImage`

## Usage (Future)

1. Launch Philibert
2. Enter your Anthropic API key in Settings
3. Select a working directory for your project
4. Start chatting with Claude!
5. Review and approve file changes before they're executed
6. Watch your code come to life

## Development Setup

### Prerequisites
- Node.js 20+ (for development only)
- npm 10+

### Getting Started
```bash
# Clone the repository
git clone https://dev.web.wr0ng.name/wrongname/philibert.git
cd philibert

# Install dependencies
npm install

# Start development server
npm run start
```

### Build Commands
```bash
# Package app (no installer)
npm run package

# Create platform-specific installers
npm run make

# Run linter
npm run lint

# Type checking
npm run typecheck
```

### Tests
There are two suites, and a change is only tested when both pass.

```bash
# Unit and component tests, in happy-dom (no layout engine)
npm test

# Tests that need real layout and real input — scrolling, the message
# list's virtualisation, pasting images — in headless Chromium
npm run test:browser
```

- `npm test` leaves out every `*.browser.test.ts`: happy-dom has no layout, so
  anything about heights, offsets or scrolling lives in the browser suite
  (`vitest.browser.config.mts`). A green `npm test` says nothing about those.
- `npm run test:browser` first installs the Chromium build that the project's
  Playwright version expects (`pretest:browser`). It downloads nothing when
  that build is already in Playwright's cache (`~/.cache/ms-playwright` on
  Linux), and puts it back when the cache was cleared — another project's
  `playwright uninstall --all` removes it, for one.
- The browser suite does not run in CI: the runner has too little memory for a
  browser alongside the build. Run it locally before pushing a change to
  anything it covers.
- A test that prints a warning or an error fails, in both suites
  (`src/test-setup/no-unasserted-logs.ts`). One that causes a failure on
  purpose spies on the logger, which silences it, and asserts what was logged:
  `vi.spyOn(logger, 'error').mockImplementation(() => {})`, then
  `expect(error).toHaveBeenCalledExactlyOnceWith(…)`.

### Seeing a change in the app
Tests are not the last word: drive the changed screen in the real app.
`scripts/dev/` holds the development toolbox, which is not part of the app or
its packages.

```bash
npm run app -- start             # headless; --watch to see it on the desktop
npm run app -- page "document.title"                     # evaluate in the window
npm run app -- main "process.mainModule.require('electron').app.getVersion()"
npm run app -- screenshot /tmp/shot.png
npm run app -- stop              # stops it and deletes its profile
```

- `start` runs `electron-forge start` on a throwaway profile (a folder of its
  own as `XDG_CONFIG_HOME`, never `~/.config/Philibert`) with a fake API key,
  and returns once the window shows the app. Nothing reaches Claude.
- `main` evaluates in the main process, through its inspector: the way to
  inject what main would send the window, e.g. an update offer with
  `webContents.send('update:available', { version, releaseNotes })`.
  Expressions can `await`; their value is printed as JSON.
- The renderer hot-reloads; a main-process change needs `stop` and `start`.

## Architecture

```
Electron App
├── Main Process (Node.js)
│   ├── Claude Code Service (wraps @anthropic-ai/claude-code)
│   ├── File Watcher Service
│   ├── Config Service (secure API key storage)
│   └── IPC Handlers
│
└── Renderer Process (Vue 3)
    ├── Chat Interface
    ├── File Browser
    ├── Settings Panel
    └── Action Approval UI
```

## Security

- API keys encrypted at rest using Electron's safeStorage
- Context isolation enabled (no direct Node.js access from renderer)
- All IPC communication through secure contextBridge
- File system access limited to user-selected directories
- Code signing for macOS and Windows installers

## Contributing

This project is in early development. Contributions welcome once MVP is complete.

## License

TBD

## Acknowledgments

- Built on top of [@anthropic-ai/claude-code](https://www.npmjs.com/package/@anthropic-ai/claude-code)
- Powered by [Anthropic's Claude AI](https://www.anthropic.com/claude)
- UI framework: [Vue.js](https://vuejs.org/)
- Desktop framework: [Electron](https://www.electronjs.org/)

---

**Note**: This is a community project and is not officially affiliated with Anthropic.
