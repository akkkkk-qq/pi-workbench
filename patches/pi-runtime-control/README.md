# work-pi trusted runtime control patch

This Windows adaptation ports Joye's object-capability design to the locally pinned Pi 0.85.1 and
pi-telegram 0.45.0. It patches a disposable copy only. The six fixed before/after hashes are the
activation contract; drift is refused.

```powershell
node patches/pi-runtime-control/apply.mjs --pi-baseline runtimes/pi-0.85.1/node_modules/@earendil-works/pi-coding-agent --bridge-baseline .pi-agent-joye/npm/node_modules/@llblab/pi-telegram --target tmp/pi-runtime-control
node patches/pi-runtime-control/apply.mjs --target tmp/pi-runtime-control --verify
node patches/pi-runtime-control/apply.mjs --pi-baseline runtimes/pi-0.85.1/node_modules/@earendil-works/pi-coding-agent --bridge-baseline .pi-agent-joye/npm/node_modules/@llblab/pi-telegram --target tmp/pi-runtime-control --rollback
```

Rollback restores only the six managed files and leaves every unrelated file in the target intact.
The production extension remains gated unless all four runtime handshake flags are present.

The commands above prepare and verify an isolated copy. To install into the actual single Pi runtime
and agent directory, first stop Pi sessions using those files, then run:

```powershell
node patches/pi-runtime-control/install.mjs
node patches/pi-runtime-control/install.mjs --verify
node patches/pi-runtime-control/verify-installed.mjs
```

`install.mjs` verifies all six baseline hashes, stages the patch, saves a timestamped backup under
`.runtime/pi-runtime-control-backup/`, installs the six files, and verifies their final hashes.
It refuses mixed or unknown versions. The command prints the exact backup path. To roll back that
installation after stopping Pi sessions, run `node patches/pi-runtime-control/install.mjs --rollback
<printed-backup-path>`; rollback verifies the backup and refuses foreign live edits.

## Recognized mixed state (`mixed-recovery`)

A runtime reinstall can restore only the Pi core files and leave the bridge patched. That half-installed
state used to be refused as "mixed", so the only way forward was the manual route. `install.mjs` now
recognizes it: every file must be either the pinned baseline or the pinned patched hash (anything else
is still refused before a single write), and the install then patches the baseline files while copying
the already patched bridge files byte-identically. The mode is reported as `mixed-recovery`.

Each install records what the six files *really* were in `receipt.json` (`state` plus a per-file
`hashes` map), and `--rollback` restores exactly those bytes — a rollback after a mixed recovery puts
the core back to baseline and leaves the bridge patched instead of writing a stale all-baseline
snapshot. Backups written before this change have no `hashes` map; they keep the old baseline-only
semantics.

The live paths are the default. `--pi-root <dir> --bridge-root <dir> --backup-root <dir>` point the
same code path at a throwaway copy, which is how the recovery is rehearsed:

```powershell
node patches/pi-runtime-control/verify-recovery.mjs   # isolated rehearsal + four-flag handshake
node patches/pi-runtime-control/verify.mjs            # patch semantics on a full isolated copy
```

A successful install does not change a running Pi: it keeps the code it already loaded until that
session restarts. Restart the main Pi (Telegram `/restart`) to activate the recovered runtime.

The handshake probe starts a temporary RPC Pi against an empty agent directory and loads the actual
installed bridge. It does not prove Telegram ownership or message delivery. A tokenless Pi session
has no Telegram target, so Relay will reject internal event injection in that mode.
