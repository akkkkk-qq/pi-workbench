# Contributing

Issues and pull requests are welcome.

## Local development

```bash
npm install
npm test
node ws-standalone.mjs doctor
node ws-standalone.mjs
```

Never commit `config.json`, `.env`, App Secret, verification tokens, or session files.

## Pull requests

- Keep changes focused.
- Explain user-visible behavior changes.
- Run `npm test` and `npm pack --dry-run`.
- Preserve backward-compatible Feishu commands when practical.
