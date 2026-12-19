/**
 * Versioned local patch: trusted internal turns never project to Telegram.
 *
 * Baseline is the bridge that is actually loaded here: @llblab/pi-telegram 0.45.0. The patch is
 * expressed as anchored replacements rather than a line-numbered diff, because the anchor text is
 * what the baseline hash already pins down — a diff would add a second, weaker way to be wrong.
 *
 * What it fixes and what it deliberately does NOT:
 *  - It stops the BRIDGE from projecting the assistant output of a turn that a coordinating
 *    extension started (the "internal turn"), including streamed previews and final extraction,
 *    because those all pass `isEligibleEvent`.
 *  - The turn is identified by a claim on a runtime-held object (a Symbol-keyed registry on
 *    globalThis), not by a text prefix, not by a customType, and not by the assistant's own words.
 *    A product cannot obtain the mark by formatting its text a certain way.
 *  - It does NOT validate anything before the model consumes a message. That is a Pi core concern
 *    (agent-core's queue/prompt path) and is out of scope for this patch; see the accompanying
 *    status note.
 */
export const PATCH_ID = "pi-telegram-internal-silence";

export const BASELINE = {
  package: "@llblab/pi-telegram",
  version: "0.45.0",
  files: {
    "lib/activity.ts": "8a81d869a9853bb3204e2df8b7bf4a52f04be1b7712ebec76dd516289af0393c",
  },
};

/** The registry contract both sides share. Minted by the extension, claimed by the bridge. */
export const REGISTRY_KEY = "work-pi.internal-turn.v1";

const BLOCK = `
// --- work-pi local patch: trusted internal turn (v1) -------------------------
// A turn started by a coordinating extension rather than by a user must not project its
// assistant output. The mark is claimed from a runtime-held object, never inferred from text,
// a customType, or the assistant's own wording.
const WORK_PI_INTERNAL_TURN_KEY = Symbol.for("${REGISTRY_KEY}");
const workPiInternalActivities = new Set<string>();
function claimWorkPiInternalTurn(): boolean {
  const registry = (globalThis as unknown as Record<symbol, unknown>)[WORK_PI_INTERNAL_TURN_KEY];
  if (typeof registry !== "object" || registry === null) return false;
  const claim = (registry as { claim?: unknown }).claim;
  if (typeof claim !== "function") return false;
  try { return (claim as () => boolean).call(registry) === true; } catch { return false; }
}
// ---------------------------------------------------------------------------
`;

export const EDITS = {
  "lib/activity.ts": [
    {
      why: "define the shared internal-turn registry and the claim helper",
      find: 'const TELEGRAM_ACTIVITY_REGISTRY_KEY = "__piTelegramActivityRegistry__";\n',
      replace: 'const TELEGRAM_ACTIVITY_REGISTRY_KEY = "__piTelegramActivityRegistry__";\n' + BLOCK,
      expected: 1,
    },
    {
      why: "record an activity as internal at creation time, before any segment is emitted",
      find: [
        "    activityTarget = activeTelegramTarget",
        "      ? cloneActivityTarget(activeTelegramTarget)",
        "      : undefined;",
        "    sequence = 0;",
      ].join("\n"),
      replace: [
        "    activityTarget = activeTelegramTarget",
        "      ? cloneActivityTarget(activeTelegramTarget)",
        "      : undefined;",
        "    // work-pi local patch: a trusted internal turn is recorded and never projected.",
        "    if (claimWorkPiInternalTurn()) workPiInternalActivities.add(activityId);",
        "    sequence = 0;",
      ].join("\n"),
      expected: 1,
    },
    {
      why: "exclude read-back and final extraction of an internal turn's text",
      find: [
        "  const isEligibleEvent = (event: TelegramAssistantSegmentEvent): boolean =>",
        '    (event.source === "telegram" && event.placement === "intermediate") ||',
        '    event.source === "local" ||',
        '    event.source === "autonomous" ||',
        '    event.source === "unknown";',
      ].join("\n"),
      replace: [
        "  const isEligibleEvent = (event: TelegramAssistantSegmentEvent): boolean =>",
        "    // work-pi local patch: an internal turn never projects, whatever its source.",
        "    !workPiInternalActivities.has(event.activityId) &&",
        '    ((event.source === "telegram" && event.placement === "intermediate") ||',
        '      event.source === "local" ||',
        '      event.source === "autonomous" ||',
        '      event.source === "unknown");',
      ].join("\n"),
      expected: 1,
    },
    {
      why: "bound the set per generation so silence cannot leak into a later user turn",
      find: ["      admitted.clear();", "      tail = Promise.resolve();"].join("\n"),
      replace: [
        "      admitted.clear();",
        "      // work-pi local patch: silence is per generation, so it cannot leak to a later user turn.",
        "      workPiInternalActivities.clear();",
        "      tail = Promise.resolve();",
      ].join("\n"),
      expected: 1,
    },
  ],
};

/** Recorded by the first successful apply; a later run must reproduce it or fail. */
export const AFTER_SHA256 = {
  "lib/activity.ts": null,
};
