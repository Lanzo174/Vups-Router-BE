import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyAmbiguousRequest } from "./ambiguity.js";

test("backend mirror: a brand image request without a verb is ambiguous", () => {
  const asked = classifyAmbiguousRequest("I need a ChatGPT image.");
  assert.ok(asked);
  assert.equal(asked.kind, "image-target");
  assert.deepEqual(asked.options, [
    "Find an existing image in ChatGPT",
    "Generate a new AI image",
    "Screenshot the ChatGPT window"
  ]);
});

test("backend mirror: clear requests never park", () => {
  for (const text of [
    "Take a screenshot of the ChatGPT window.",
    "Generate a ChatGPT-style image of a robot.",
    "Find me an image of a Lamborghini.",
    "Open Chrome and search OpenRouter."
  ]) {
    assert.equal(classifyAmbiguousRequest(text), null, text);
  }
});
