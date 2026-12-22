const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { verifyPrograms } = require("../scripts/verify-programs");
const { files, weights } = require("../app/whisper");
const { program } = require("../app/on-device");
const { build } = require("../package.json");

const digest = createHash("sha256").update("model").digest("hex");
for (const [platform, key] of [
  ["darwin", "mac"],
  ["win32", "win"],
]) {
  const folders = {
    whisper: files(platform),
    llama: [program(platform), "LICENSE"],
  };
  test(`${key} packages only the expected speech and model files`, (t) => {
    const root = fs.mkdtempSync(join(tmpdir(), "opensky-programs-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const digests = Object.fromEntries(
      Object.keys(weights(platform)).map((name) => [name, digest]),
    );
    const check = () => verifyPrograms(root, platform, digests);
    for (const [name, expected] of Object.entries(folders)) {
      fs.mkdirSync(join(root, name));
      for (const file of expected)
        fs.writeFileSync(
          join(root, name, file),
          Object.hasOwn(digests, file) ? "model" : "fixture",
        );
    }
    check();
    for (const [name, expected] of Object.entries(folders)) {
      const stale = join(root, name, "old-server");
      fs.writeFileSync(stale, "fixture");
      assert.throws(check, /Unexpected file in/);
      fs.unlinkSync(stale);
      const needed = join(root, name, expected[0]);
      fs.unlinkSync(needed);
      assert.throws(check, /Missing (?:whisper|llama) component/);
      fs.writeFileSync(needed, "fixture");
    }
    for (const model of Object.keys(digests)) {
      fs.writeFileSync(join(root, "whisper", model), "other");
      assert.throws(check, /does not match its checksum/);
      fs.writeFileSync(join(root, "whisper", model), "model");
    }
  });
  test(`${key} copies nothing else from the build folders`, () => {
    for (const { to, filter } of build[key].extraResources)
      assert.deepEqual([...filter].sort(), [...folders[to]].sort());
  });
}
