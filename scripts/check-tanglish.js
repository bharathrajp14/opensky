// node scripts/check-tanglish.js [path to the installed whisper directory]
// eSpeak NG (espeakng-loader 0.2.4), en/ta, 145 wpm, 16 kHz mono PCM16.
// The three fixtures switch voices at word boundaries, with 75 ms gaps.
// Only inspect the parsed action. Never open a microphone or send input.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { local } = require("../app/commands");
const { transcribe, usePackagedWhisper } = require("../app/local-services");
const { wave } = require("../app/speech");
const { WhisperServer, mixedModel } = require("../app/whisper");

async function check() {
  const language = "ta-Latn";
  const folder =
    process.argv[2] || join(__dirname, "../vendor/whisper/win-" + process.arch);
  const server = new WhisperServer(resolve(folder), { language });
  assert.equal(server.model, mixedModel, "Use the Windows Tanglish build");
  assert(server.available(), "Missing speech files in " + folder);
  usePackagedWhisper(server);
  try {
    const { signal } = new AbortController();
    for (const [name, action, expected] of [
      ["browser", "open", "browser"],
      ["type", "type", "vanakkam everyone"],
      ["file", "type", "naan file open pannuren"],
    ]) {
      const pcm = readFileSync(
        join(__dirname, "../test/fixtures/tanglish-" + name + ".pcm"),
      );
      const text = await transcribe(wave(pcm, 16000), fetch, signal, language);
      const step = local(text, language);
      assert.equal(step?.action, action, text);
      // Compare the words independently of the decoder's comma placement.
      assert.equal(
        step.text.toLowerCase().replace(/[,.]/g, "").trim(),
        expected,
      );
      console.log(name, text);
    }
  } finally {
    server.close();
    usePackagedWhisper(null);
  }
}
check().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
