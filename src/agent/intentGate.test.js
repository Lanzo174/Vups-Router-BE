import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyIntentForTurn, isGreetingOnlyRequest, toolsEligibleForIntent } from "./intentGate.js";
import { DESKTOP_TOOL_NAMES, DESKTOP_TOOLS } from "../desktopTools.js";

test("greetings and thanks classify as no-tools intent", () => {
  for (const text of ["hii", "hello", "hi", "hey there", "good morning", "thanks", "thank you"]) {
    assert.equal(classifyIntentForTurn(text, []), "none", text);
  }
});

test("greeting-only detection is exact: whole-message greetings only", () => {
  // Whole-message greetings are answered as greetings with no prior
  // conversation sent upstream, so task context can never leak into them.
  for (const text of ["hii", "hello", "Hello!", "good morning", "hey there"]) {
    assert.equal(isGreetingOnlyRequest(text), true, text);
  }
  // Anything carrying a request alongside the greeting is not greeting-only:
  // the full conversation must still reach the model.
  for (const text of [
    "hello, tell me about yourself",
    "hi, open notepad",
    "thanks for the project, now add a README",
    "Create a project named Demo",
    "",
    "   "
  ]) {
    assert.equal(isGreetingOnlyRequest(text), false, JSON.stringify(text));
  }
});

test("knowledge questions without a disk target need no tools", () => {
  assert.equal(classifyIntentForTurn("What is an AI agent?", []), "none");
  assert.equal(classifyIntentForTurn("Explain how caching works", []), "none");
});

test("project and file requests are tool-eligible actions", () => {
  assert.equal(classifyIntentForTurn("Create a project named Vups-Test-Project", []), "action");
  assert.equal(classifyIntentForTurn("Read README.md", []), "action");
  assert.equal(classifyIntentForTurn("Run the project tests", []), "action");
  assert.equal(classifyIntentForTurn("List the files in my workspace", []), "action");
});

test("a question about workspace contents is inspect-only", () => {
  const intent = classifyIntentForTurn("What files are in my workspace?", []);
  assert.equal(intent, "inspect");
  assert.equal(toolsEligibleForIntent(intent, "read_file"), true);
  assert.equal(toolsEligibleForIntent(intent, "write_file"), false);
  assert.equal(toolsEligibleForIntent(intent, "run_command"), false);
});

test("greetings stay no-tools even with task history, affirmations inherit it", () => {
  const history = [
    { role: "user", content: "Create a project named Demo" },
    { role: "assistant", content: "Created." }
  ];
  assert.equal(classifyIntentForTurn("hii", history), "none");
  assert.equal(classifyIntentForTurn("yes, go ahead", history), "action");
});

const COMPUTER_USE_OBSERVATION = [
  "capture_screen",
  "get_active_window",
  "list_open_windows",
  "list_windows",
  "inspect_window",
  "inspect_accessibility_tree",
  "get_application_status",
  "list_monitors",
  "get_element_text"
];
const COMPUTER_USE_INPUT = [
  "mouse_click",
  "mouse_double_click",
  "mouse_move",
  "mouse_drag",
  "mouse_scroll",
  "keyboard_type",
  "keyboard_press",
  "keyboard_hotkey",
  "keyboard_shortcuts",
  "focus_window",
  "minimize_window",
  "maximize_window",
  "restore_window",
  "close_window",
  "launch_application",
  "open_application",
  "switch_application",
  "clipboard_read",
  "clipboard_write",
  "mouse_down",
  "mouse_up",
  "keyboard_down",
  "keyboard_up",
  "ui_automation_invoke",
  "ui_automation_set_text"
];

test("computer use tools are registered for the model", () => {
  for (const name of [...COMPUTER_USE_OBSERVATION, ...COMPUTER_USE_INPUT]) {
    assert.ok(DESKTOP_TOOL_NAMES.includes(name), `registered name ${name}`);
    assert.ok(
      DESKTOP_TOOLS.some(tool => tool.function?.name === name),
      `model-readable definition for ${name}`
    );
  }
});

test("canonical intent parity for desktop-control phrasing", () => {
  assert.equal(classifyIntentForTurn("How does Notepad work?", []), "none");
  assert.equal(classifyIntentForTurn("Is Notepad installed?", []), "inspect");
  assert.equal(classifyIntentForTurn("What windows are open?", []), "inspect");
  assert.equal(classifyIntentForTurn("Open Windows Notepad", []), "action");
  assert.equal(classifyIntentForTurn("Open Notepad and save a document", []), "action");
  assert.equal(classifyIntentForTurn("Take a screenshot and tell me what is visible", []), "action");
  assert.equal(classifyIntentForTurn("Give me a screenshot of the Chrome page.", []), "action");
  assert.equal(classifyIntentForTurn("Show me a screenshot of the current window.", []), "action");
  assert.equal(classifyIntentForTurn("Write code to capture a screenshot", []), "none");
  assert.equal(classifyIntentForTurn("Generate a futuristic sports car image.", []), "action");
  assert.equal(classifyIntentForTurn("Find me an image of a Lamborghini.", []), "action");
  assert.equal(classifyIntentForTurn("Show me a picture of a mountain.", []), "action");
  assert.equal(classifyIntentForTurn("Create a project and explain its structure", []), "action");
  assert.equal(classifyIntentForTurn("Hi", []), "none");
});

test("computer use input needs an action intent; observation survives inspect; greetings get nothing", () => {
  const request = "Open Chrome and search for frogs";
  assert.equal(classifyIntentForTurn(request, []), "action");
  for (const name of [...COMPUTER_USE_OBSERVATION, ...COMPUTER_USE_INPUT]) {
    assert.equal(toolsEligibleForIntent("action", name), true, `action allows ${name}`);
    assert.equal(toolsEligibleForIntent("none", name), false, `none blocks ${name}`);
  }
  for (const name of COMPUTER_USE_OBSERVATION) {
    assert.equal(toolsEligibleForIntent("inspect", name), true, `inspect observes with ${name}`);
  }
  for (const name of COMPUTER_USE_INPUT) {
    assert.equal(toolsEligibleForIntent("inspect", name), false, `inspect must not input with ${name}`);
  }
});
