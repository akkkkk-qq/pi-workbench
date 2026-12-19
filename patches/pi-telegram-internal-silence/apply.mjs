/**
 * Applier for the internal-silence patch. Never writes to the daily install.
 *
 *   node apply.mjs --baseline <installed pkg> --target <isolated copy>   # materialize + patch
 *   node apply.mjs --target <isolated copy> --verify                     # hash check only
 *   node apply.mjs --baseline <installed pkg> --target <isolated copy> --rollback
 *   node apply.mjs --baseline <installed pkg> --target <isolated copy> --unpatch
 *
 * Behaviour, on purpose:
 *  - The baseline is opened READ-ONLY and its sha256 must equal the recorded one; a drifted
 *    install is refused instead of patched blindly.
 *  - Applying is idempotent: a target already at the after-hash is reported as already applied.
 *    A target that is neither baseline nor after-hash is refused (someone else edited it).
 *  - The first successful apply records the after-hash in manifest-out.json; later applies must
 *    reproduce it exactly, so the patch cannot silently change meaning.
 *  - Rollback restores the baseline bytes into the target. The daily install is never the target
 *    unless the caller explicitly passes it, which this script warns about and refuses by default.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AFTER_SHA256, BASELINE, EDITS, PATCH_ID } from "./patch.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// The after-hash is learned on first apply and kept next to the patch, so a later run either
// reproduces it exactly or refuses — the patch's meaning cannot drift silently.
const recordedManifest = join(here, "manifest-out.json");
let AFTER = { ...AFTER_SHA256 };
if (existsSync(recordedManifest)) {
  try {
    const parsed = JSON.parse(readFileSync(recordedManifest, "utf8"));
    if (parsed.patchId === PATCH_ID && parsed.after) AFTER = { ...AFTER, ...parsed.after };
  } catch { /* an unreadable manifest is treated as unrecorded */ }
}
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
};

const baseline = value("baseline") ? resolve(value("baseline")) : undefined;
const target = value("target") ? resolve(value("target")) : undefined;
if (!target) { console.error("--target <isolated copy> is required"); process.exit(2); }
if (baseline && !existsSync(baseline)) { console.error(`baseline not found: ${baseline}`); process.exit(2); }
// Guard rail: this tool exists to patch a COPY. Refuse anything that smells like the live install.
if (baseline && target === baseline) {
  console.error("refusing to patch the baseline in place; pass a separate --target copy");
  process.exit(2);
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

function verifyBaseline() {
  for (const [rel, want] of Object.entries(BASELINE.files)) {
    const path = join(baseline, rel);
    if (!existsSync(path)) throw new Error(`baseline file missing: ${rel}`);
    const got = sha256(path);
    if (got !== want) throw new Error(`${rel}: baseline hash mismatch\n  want ${want}\n  got  ${got}`);
  }
  console.log(`baseline ok: ${BASELINE.package}@${BASELINE.version}`);
}

function verifyTarget() {
  const report = {};
  for (const [rel, want] of Object.entries(AFTER)) {
    const path = join(target, rel);
    if (!existsSync(path)) { report[rel] = "missing"; continue; }
    const got = sha256(path);
    // Baseline first: before the after-hash is recorded, a pristine copy must still read as
    // "baseline" (not "unrecorded"), or the apply guard cannot tell it apart from a foreign edit.
    if (got === BASELINE.files[rel]) report[rel] = "baseline";
    else if (want === null) report[rel] = `unrecorded (${got})`;
    else report[rel] = got === want ? "after" : "unknown";
  }
  return report;
}

function materialize() {
  for (const rel of Object.keys(BASELINE.files)) {
    const from = join(baseline, rel);
    const to = join(target, rel);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to);
  }
}

function apply() {
  let recorded = false;
  const after = { ...AFTER };
  for (const [rel, edits] of Object.entries(EDITS)) {
    const path = join(target, rel);
    let text = readFileSync(path, "utf8");
    if (sha256(path) === BASELINE.files[rel]) {
      // Anchors are written with LF; the packaged file may be CRLF. Match in the file's own
      // convention instead of assuming one, and write back in that same convention.
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const inEol = (value) => value.split("\n").join(eol);
      for (const edit of edits) {
        const find = inEol(edit.find);
        const occurrences = text.split(find).length - 1;
        if (occurrences !== edit.expected) {
          throw new Error(`${rel}: anchor for "${edit.why}" matched ${occurrences}x, expected ${edit.expected}`);
        }
        text = text.replace(find, inEol(edit.replace));
      }
      writeFileSync(path, text);
    }
    const got = sha256(path);
    if (after[rel] === null) { after[rel] = got; recorded = true; }
    else if (after[rel] !== got) throw new Error(`${rel}: after-hash mismatch\n  want ${after[rel]}\n  got  ${got}`);
  }
  if (recorded) {
    const out = join(here, "manifest-out.json");
    writeFileSync(out, JSON.stringify({
      patchId: PATCH_ID, baseline: BASELINE, after: after, appliedAt: new Date().toISOString(),
    }, null, 2) + "\n");
    console.log(`recorded after-hashes in ${out}`);
  }
  return after;
}

try {
  if (flag("verify")) {
    console.log(JSON.stringify(verifyTarget(), null, 2));
    process.exit(0);
  }
  if (flag("rollback") || flag("unpatch")) {
    if (!baseline) { console.error("--rollback needs --baseline"); process.exit(2); }
    if (existsSync(target)) rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    for (const rel of Object.keys(BASELINE.files)) {
      const to = join(target, rel);
      mkdirSync(dirname(to), { recursive: true });
      cpSync(join(baseline, rel), to);
    }
    console.log(`restored baseline bytes into ${target} (${JSON.stringify(verifyTarget())})`);
    process.exit(0);
  }

  if (!baseline) { console.error("--baseline <installed pkg> is required to apply"); process.exit(2); }
  verifyBaseline();
  const before = verifyTarget();
  const alreadyAfter = Object.values(before).every((state) => state === "after");
  if (alreadyAfter) { console.log("already applied (idempotent no-op)"); process.exit(0); }
  const hasBaseline = Object.values(before).every((state) => state === "baseline");
  if (!hasBaseline && !Object.values(before).every((state) => state === "missing")) {
    console.error(`target is neither baseline nor after-state: ${JSON.stringify(before)}`);
    process.exit(3);
  }
  materialize();
  const after = apply();
  console.log(JSON.stringify({ patchId: PATCH_ID, target, after }, null, 2));
} catch (error) {
  console.error(`apply failed: ${error.message}`);
  process.exit(1);
}
