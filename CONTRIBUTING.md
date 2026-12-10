# Contributing to OpenBot

Thanks for helping! OpenBot is plain Node + ES modules with no build step, so getting started is quick.

## Setup

```bash
brew install node ffmpeg ollama      # Node 22.13+; Linux/Windows work too
ollama pull qwen3:8b                 # any tool-capable model
git clone https://github.com/JayDev-27/OpenBot.git
cd OpenBot && npm install
npm run app                          # desktop app (or `npm run dev` + http://localhost:4321)
```

## Before you open a PR

- `npm run check` must pass (syntax-checks every JS file; CI runs the same).
- Keep the no-build-step style: plain ES modules, no frameworks, no bundler.
- Match the existing UI: dark by default, both themes must work, keyboard accessible.
- New agent tools need a `risk` (`read`, `write` or `dangerous`). Anything with side effects outside the bot's own workspace is `dangerous` (defaults to **Ask**).
- Never let a tool handle passwords, payment details or 2FA codes.
- Don't add telemetry, accounts or calls to third-party services that aren't opt-in.

## Project map

- `server/`: Express API, SQLite, agent runtime, tools, bridges, video pipeline
- `public/`: the app UI (vanilla JS modules)
- `electron/`: the desktop shell
- `site/`: the download landing page

## Reporting bugs and ideas

Use the issue templates. For security problems, see [SECURITY.md](SECURITY.md) instead of opening a public issue.
