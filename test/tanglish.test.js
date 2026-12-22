const test = require("node:test");
const assert = require("node:assert/strict");
const {
  languageCatalog,
  languageInstructions,
  whisperLanguage,
} = require("../app/languages");
const { local } = require("../app/commands");
const { transcribe } = require("../app/local-services");
const { Speech, wave } = require("../app/speech");
const LocalVision = require("../app/local-vision");
const { WhisperServer, model, mixedModel } = require("../app/whisper");

const mode = "ta-Latn";
const clip = wave(Buffer.alloc(32000), 16000);
function hear(text, language = mode) {
  return transcribe(
    clip,
    async (_, { body }) => {
      assert.equal(body.get("translate"), "false");
      return Response.json({ text: text ?? body.get("prompt") });
    },
    new AbortController().signal,
    language,
  );
}

test("Tanglish has its own voice choice and English-letter reply instructions", () => {
  const entry = languageCatalog().find((item) => item.id === mode);
  assert.match(entry.native, /Tanglish/);
  assert.match(languageInstructions(mode), /Latin letters/);
  assert.equal(whisperLanguage(mode), "ta");
  assert.equal(whisperLanguage("ta"), "ta");
  for (const [language, expected] of [
    [mode, mixedModel],
    ["en", model],
    ["auto", model],
  ]) {
    const server = new WhisperServer("speech", { platform: "win32", language });
    assert.equal(server.args(123, "/test").at(-1), expected);
  }
});

test("a third language gets one local Tamil pass under the same deadline", async () => {
  const calls = [];
  const request = async (url, { body, signal }) => {
    calls.push([url, body.get("language"), signal]);
    return Response.json(
      calls.length === 1
        ? { language: "thai", text: "Click" }
        : { language: "tamil", text: "Type நான் file open பண்றேன்" },
    );
  };
  assert.equal(
    await transcribe(clip, request, new AbortController().signal, mode),
    "type naan file open pannuren",
  );
  assert.deepEqual(
    calls.map((c) => c[1]),
    ["auto", "ta"],
  );
  assert.equal(calls[0][0], calls[1][0]);
  assert.equal(calls[0][2], calls[1][2]);
  const stop = new AbortController();
  let attempts = 0;
  await assert.rejects(
    transcribe(
      clip,
      async () => {
        attempts++;
        stop.abort();
        return Response.json({ language: "thai", text: "Click" });
      },
      stop.signal,
      mode,
    ),
    { name: "AbortError" },
  );
  assert.equal(attempts, 1);
  for (const text of [
    "日本語",
    "கக".repeat(20),
    "hello ".repeat(12),
    "broken\uFFFD",
  ])
    assert.equal(await hear(text), "");
});

test("mixed speech across a pause gives one literal field action and needs no picture", async () => {
  const actions = [],
    previews = [];
  let calls = 0;
  const done = Promise.withResolvers();
  const client = new LocalVision(
    null,
    {
      language: mode,
      arm() {},
      cancel() {},
      status() {},
      partial: (text) => previews.push(text),
      frame: assert.fail,
      act: async (steps, local) => {
        assert.equal(local, true);
        actions.push(...steps);
      },
      done: done.resolve,
      error: done.reject,
    },
    async (url) => {
      assert.equal(new URL(url).hostname, "127.0.0.1");
      calls++;
      return Response.json({ text: "Type நான் file open பண்றேன்!" });
    },
  );
  const play = (n, loud = false) => {
    for (let i = 0; i < n; i++) client.audio(Buffer.alloc(640, loud ? 20 : 0));
  };
  play(32, true);
  play(24);
  play(18, true);
  assert.equal(calls, 0);
  play(60);
  await done.promise;
  assert.equal(calls, 1);
  assert.deepEqual(previews, ["type naan file open pannuren!"]);
  assert.deepEqual(actions, [
    { action: "type", text: "naan file open pannuren!" },
  ]);
  client.close();
});

test("spoken Type keeps punctuation and romanizes only the Tanglish payload", async () => {
  for (const [speech, expected] of [
    ["Type நான் file open பண்றேன்!", "naan file open pannuren!"],
    [
      "டைப் நான் சொல்றது புரிஞ்சுக்குற மாதிரி.",
      "naan solradhu purinjukkura maadhiri.",
    ],
    ["type தமிழ், Sky_12 and மீனா?", "thamizh, Sky_12 and meenaa?"],
    ["Type நான் ஃபைல் ஓபன் பண்றேன்", "naan file open pannuren"],
    ["Type கோடு".normalize("NFD"), "kodu"],
    ["Type don't click. Stop!", "don't click. Stop!"],
  ]) {
    assert.deepEqual(local(await hear(speech), mode), {
      action: "type",
      text: expected,
    });
  }
  assert.equal(await hear("Type Hi, Sky!", "en"), "Type Hi, Sky!");
  assert.equal(await hear("Type தமிழ்!", "ta"), "Type தமிழ்!");
  assert.equal(local("type தமிழ்", mode).text, "தமிழ்");
  assert.equal(await hear(null), "");
  assert.equal(await hear("[BLANK_AUDIO]"), "");
});

test("only exact mixed shortcuts work, never a partial command or a negation", () => {
  for (const text of [
    "browser open pannunga",
    "Browser open, pannunga.",
    "Browser open பண்ணுங்க.",
    "பிரவுசர் ஓபன் பண்ணுங்க",
  ]) {
    assert.deepEqual(local(text, mode), { action: "open", text: "browser" });
    assert.equal(local("don't " + text, mode), undefined);
    assert.equal(local(text + " வேண்டாம்", mode), undefined);
    assert.equal(local(text, "en"), undefined);
  }
  assert.equal(local("keela scroll pannunga", mode).dy, 600);
  assert.equal(local("மேலே உருட்டு", mode).dy, -600);
  assert.equal(local("scroll down", mode).dy, 600);
});

test("quiet local speech after room tone starts and a soft ending cancels stale words", async () => {
  let starts = 0;
  const requests = [];
  const speech = new Speech(
    () => starts++,
    () => {},
    null,
    16000,
  );
  speech.useLocalTranscription(async (_, signal) => {
    requests.push(signal);
    return "type hello";
  });
  function push(level, n) {
    const block = Buffer.alloc(640);
    for (let i = 0; i < 320; i++)
      block.writeInt16LE(i % 2 ? level : -level, 2 * i);
    for (let j = 0; j < n; j++) speech.push(block);
  }
  push(40, 30);
  push(290, 2);
  push(40, 14);
  assert.equal(starts, 0);
  push(290, 10);
  assert.equal(starts, 1);
  push(40, 8);
  assert.equal(requests.length, 1);
  push(235, 6);
  assert.ok(requests[0].aborted);
  speech.reset();
  push(260, 100);
  assert.equal(starts, 1);
});
