# Third-Party Notices & Attribution

This repository is licensed under the [MIT License](LICENSE), except where specific subdirectories or third-party components carry their own licenses and copyright notices listed below.

## Upstream Reference & Inspiration

- **[joyehuang/pi-agent-config](https://github.com/joyehuang/pi-agent-config)** (Joye Huang)
  - Provides the upstream personal AI workbench configuration templates, memory/session extension designs, and Telegram bridge concepts adapted for Windows in this repository.
  - Local Windows platform adaptations and additional workbench subsystems (delivery protocol, relay orchestration, mail/webhook modules, Windows launcher/supervisor) are maintained independently in this repository.

## Bundled / Adapted Subcomponents

- **`agentops-dashboard/`**
  - License: MIT License — see [agentops-dashboard/LICENSE](agentops-dashboard/LICENSE)
  - Attribution: Joye Huang (upstream memory-dashboard UI & chart components) and work-pi contributors (local Windows adaptation & interactive AgentOps console).

- **`vendor/pi-feishu-agent/`**
  - License: MIT License — see [vendor/pi-feishu-agent/LICENSE](vendor/pi-feishu-agent/LICENSE)
  - Copyright (c) 2026 LuckyMe (with local Windows runtime adaptations, streaming card, and media/dialog support).

- **`agent-workspace/templates/terminal-slide-deck/`**
  - License: See [agent-workspace/templates/terminal-slide-deck/LICENSE](agent-workspace/templates/terminal-slide-deck/LICENSE).

## External Runtime Ecosystem (Installed Separately)

These tools and packages are installed separately by the user at setup time and are subject to their respective licenses:

- **Pi Coding Agent** (`@earendil-works/pi-coding-agent`)
- **Pi Telegram Bridge** (`@llblab/pi-telegram`)
- **Herdr** (optional process/pane host)
- **mem0 / fastembed / qdrant-client** (optional Python memory subsystem dependencies)
