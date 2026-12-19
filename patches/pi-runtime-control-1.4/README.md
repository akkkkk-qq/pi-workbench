# Pi 1.4.0 runtime control adaptation

This local Windows adaptation retains Joye's message-object capability design from
the existing `../pi-runtime-control/` patch. It targets the published Pi **1.4.0**
and pi-agent-core **1.4.0** bytes, including the production bundle. The existing
pi-telegram **0.45.0** patched files must match the previous manifest exactly.
The installer checks those bridge files without rewriting them. It also patches the
0.45.0 `index.ts` entrypoint: role `worker` returns before the extension factory,
while main, interactive and unspecified roles retain upstream behavior. The entry
shares the installer’s existing hash checks, backups and rollback.

Pi 1.4 moved prompt preparation to `_startRun` / `_prepareRun`. The patch carries
the capability through that trigger, attaches it before optional system-message
insertion, validates at admission/queue/loop boundaries, and retains rejected
next-turn context. Internal output classification remains process-local; text
and persisted transcripts cannot grant authority.

Install only while sessions using the target are stopped. Always use explicit
paths; prepare new runtimes outside `runtimes/pi-*` until verified because the
PowerShell resolver automatically selects the highest version in that directory.

```powershell
node patches/pi-runtime-control-1.4/install.mjs --pi-root <package-directory> --bridge-root <bridge-directory> --backup-root <backup-directory>
node patches/pi-runtime-control-1.4/install.mjs --pi-root <package-directory> --bridge-root <bridge-directory> --verify
node patches/pi-runtime-control-1.4/verify.mjs <package-directory> <bridge-directory>/index.ts
```

The installer refuses unrecognized hashes before writing, saves observed bytes
and a receipt, verifies output hashes, and restores them on installation failure.
Running it again is idempotent. It does not stop processes or switch launchers.

The verifier uses temporary agent directories, a loopback model provider and a
synthetic stdio MCP server. It checks source queue priority, source and bundled
pre-model rejection, internal classification, ordinary reply recovery, real MCP
tool execution, and explicit MCP disable. It never sends Telegram messages or
uses real mailbox/model credentials. Separately run the existing bridge harness
and real Pi supervisor tests to validate output suppression and session control.

For upgrade rollback, stop affected sessions, restore the backed-up application
files, move `runtimes/pi-1.4.0` outside the resolver's `pi-*` candidates, and point
`pi-current` back to the retained 0.85.1 runtime. Removing only the junction is
insufficient: the PowerShell resolver chooses the highest usable runtime. Remove
the junction itself non-recursively; never recursively delete its target.
