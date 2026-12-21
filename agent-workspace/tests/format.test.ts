import assert from "node:assert/strict";
import test from "node:test";
import { formatAgents } from "../src/format.ts";

test("shows pane ids when agent names are duplicated", () => {
  const text = formatAgents([
    { name: "pi", paneId: "w3:p1", state: "idle", raw: {} },
    { name: "pi", paneId: "w3:p2", state: "working", raw: {} },
  ]);

  assert.match(text, /pi \(w3:p1\) \[idle\]/u);
  assert.match(text, /pi \(w3:p2\) \[working\]/u);
});
