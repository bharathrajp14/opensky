const test = require("node:test");
const assert = require("node:assert/strict");
const { cleanTranscript, local } = require("../app/commands");
const { conversation } = require("../app/conversation");
test("Whisper Notepad errors are fixed only for standalone launch requests", () => {
  for (const text of ["Open NodePad.", "open note pad", "Open the node pad!"])
    assert.deepEqual(local(cleanTranscript(text), "auto", "win32"), {
      action: "open",
      text: "notepad",
    });
  for (const text of [
    "type Open NodePad",
    "Open NodePad and write",
    "Search for NodePad",
  ])
    assert.equal(cleanTranscript(text), text);
});
test("short edits and recap use recent answers without treating desktop instructions as chat", () => {
  const history = [{ role: "assistant", content: "Sample" }];
  for (const q of [
    "Make it shorter.",
    "Translate it into Tamil.",
    "Change it back to English.",
    "What did we just do?",
  ]) {
    assert.ok(conversation(q, history));
    assert.equal(conversation(q, []), undefined);
  }
  for (const q of [
    "Make it shorter in Notepad",
    "Translate it into Tamil and send",
    "Save it on my Desktop.",
  ])
    assert.equal(conversation(q, history), undefined);
});
test("Windows checks every visible title before and after capture without exposing it", async () => {
  const { privateTitle, checkedCapture } = require("../app/screen-privacy");
  for (const title of [
    "*account-recovery-codes.txt - Notepad",
    "Passwords - Chrome",
    "secret.env - Editor",
    "1Password",
    "Backup codes – Browser",
  ])
    assert.ok(privateTitle(title));
  for (const title of [
    "Untitled - Notepad",
    "Expense_Report.txt",
    "Calculator",
  ])
    assert.ok(!privateTitle(title));
  let reads = 0;
  const capture = async () => ++reads;
  await assert.rejects(
    checkedCapture(() => true, capture),
    /Paused/,
  );
  assert.equal(reads, 0);
  await assert.rejects(
    checkedCapture(() => reads > 0, capture),
    /Paused/,
  );
  assert.equal(reads, 1);
  assert.equal(await checkedCapture(() => false, capture), 2);
});

test("Notepad uses one carriage return per line break with no shortcut injection", async () => {
  const { typeWindowsText } = require("../app/input-guard");
  const chars = [];
  await typeWindowsText(
    "A\r\nB\nC",
    { active: () => 1, type: (c) => chars.push(c) },
    () => {},
    () => {},
    1,
    { notepad: true },
  );
  assert.deepEqual(chars, ["A", "\r", "B", "\r", "C"]);
});

test("Notepad newline goes only to the original editor, never through a key shortcut", async () => {
  const { typeWindowsText } = require("../app/input-guard");
  const typed = [];
  let field = 42;
  const driver = {
    active: () => 1,
    notepadEditor: () => field,
    insertText: (id, text) => typed.push(text === "\r\n" ? id : text),
    type: (c) => typed.push(c),
  };
  await typeWindowsText(
    "A\nB",
    driver,
    () => {},
    () => {},
    1,
    { notepad: true },
  );
  assert.deepEqual(typed, ["A", 42, "B"]);
  typed.length = 0;
  await assert.rejects(
    typeWindowsText(
      "A\nB",
      driver,
      () => {},
      () => {
        field = 43;
      },
      1,
      { notepad: true },
    ),
    /target changed/,
  );
  assert.deepEqual(typed, ["A"]);
});

test("a small verified Notepad edit needs the same editor and an exact selection change", async () => {
  const { typeWindowsText } = require("../app/input-guard");
  for (const [editor, after, expected] of [
    [9, [8, 8], true],
    [9, [7, 8], false],
    [9, [10, 10], false],
    [12, [8, 8], false],
  ]) {
    const calls = [];
    const driver = {
      active: () => 1,
      notepadEditor: () => (calls.length ? editor : 9),
      selection: () => (calls.length ? after : [7, 8]),
      insertText: (id, value) => calls.push([id, value]),
      type: () => assert.fail("No keyboard fallback"),
    };
    const verified = await typeWindowsText(
      "X",
      driver,
      () => {},
      () => {},
      1,
      { notepad: true },
    );
    assert.equal(verified, expected);
    assert.deepEqual(calls, [[9, "X"]]);
  }
});
test("editor insertion failure never falls back to typing", async () => {
  const { typeWindowsText } = require("../app/input-guard");
  const driver = {
    active: () => 1,
    notepadEditor: () => 9,
    selection: () => null,
    insertText: () => {
      throw Error("Failed");
    },
    type: () => assert.fail("duplicate"),
  };
  await assert.rejects(
    typeWindowsText(
      "test",
      driver,
      () => {},
      () => {},
      1,
      { notepad: true },
    ),
    /Failed/,
  );
});
