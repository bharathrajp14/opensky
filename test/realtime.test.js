const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setImmediate: tick } = require("node:timers/promises");
const Live = require("../app/realtime");

class Socket extends EventEmitter {
  readyState = 0;
  sent = [];
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  close() {
    this.readyState = 3;
  }
  terminate() {
    this.close();
  }
  send(str) {
    this.sent.push(JSON.parse(str));
  }
}

const session = {
  type: "realtime",
  output_modalities: ["text"],
  audio: {
    input: { format: { type: "audio/pcm", rate: 24000 } },
  },
  tools: [{ type: "function", name: "desktop" }],
};

test("a custom live server must confirm its capabilities before it receives audio or screen data", async () => {
  for (const baseUrl of [
    "http://localhost:8000/v1",
    "https://example.org/team/v1",
  ]) {
    let captured = 0;
    const { client, ws } = setup({
      provider: "custom",
      baseUrl,
      model: "sample/live",
      frame: async () => {
        captured++;
        return "data:image/jpeg;base64,AA==";
      },
    });
    const started = client.ask("Look");
    ws.open();
    client.audio(Buffer.alloc(960));
    await tick();
    assert.equal(captured, 0);
    assert.deepEqual(
      ws.sent.map(({ type }) => type),
      ["session.update"],
    );
    assert.equal(
      ws.url,
      baseUrl.replace(/^http/, "ws") + "/realtime?model=sample%2Flive",
    );
    assert.equal(ws.options.followRedirects, false);
    ws.emit("message", JSON.stringify({ type: "session.updated", session }));
    await client.voiceReady();
    await started;
    assert.equal(captured, 1);
    client.audio(Buffer.alloc(960));
    assert.equal(ws.sent.at(-1).type, "input_audio_buffer.append");
    client.close();
  }
});

test("an unsupported or closed custom live session never releases its queued request", async () => {
  for (const close of [false, true]) {
    const { client, ws, errors } = setup({
      provider: "custom",
      baseUrl: "http://localhost:8000/v1",
      model: "example",
      frame: assert.fail,
      act: assert.fail,
    });
    const ready = client.voiceReady();
    const turn = client.ask("Look").catch(() => {});
    ws.open();
    if (close) client.close();
    else {
      ws.emit(
        "message",
        JSON.stringify({
          type: "session.updated",
          session: { ...session, tools: [] },
        }),
      );
    }
    await assert.rejects(ready);
    await turn;
    assert.deepEqual(
      ws.sent.map(({ type }) => type),
      ["session.update"],
    );
    assert.equal(ws.readyState, 3);
    assert.equal(errors.length, close ? 0 : 1);
  }
});

test("custom live speech sends only changed observations between the opening and final frames", async () => {
  let frame = "data:image/jpeg;base64,AA==";
  const { client, ws } = setup({
    provider: "custom",
    baseUrl: "http://localhost:8000/v1",
    model: "example",
    frame: async () => frame,
  });
  ws.open();
  ws.emit("message", JSON.stringify({ type: "session.updated", session }));
  client.speaking = client.generation;
  const sample = async () => {
    await client.prefetch(client.generation);
    clearTimeout(client.refresh);
  };
  await sample();
  client.uploadedAt -= 1000;
  await sample();
  frame = "data:image/jpeg;base64,AQ==";
  await sample();
  assert.deepEqual(
    ws.sent
      .filter((e) => e.type === "conversation.item.create")
      .map((e) => e.item.content[0].image_url),
    ["data:image/jpeg;base64,AA==", frame],
  );
  client.close();
});

test("a slow custom live connection stops instead of queueing stale microphone data", async () => {
  const { client, ws, errors } = setup({
    provider: "custom",
    baseUrl: "http://localhost:8000/v1",
    model: "example",
  });
  ws.open();
  ws.emit("message", JSON.stringify({ type: "session.updated", session }));
  await client.voiceReady();
  ws.bufferedAmount = 2 * 1024 * 1024;
  client.audio(Buffer.alloc(960));
  assert.equal(ws.readyState, 3);
  assert.equal(errors.length, 1);
  assert.deepEqual(
    ws.sent.map(({ type }) => type),
    ["session.update"],
  );
});

function setup(overrides = {}) {
  const errors = [];
  const done = [];
  const acted = [];
  const client = new Live(
    "fake",
    {
      preferences: "",
      status: () => {},
      done: (s) => done.push(s),
      error: (s) => errors.push(s),
      cancel: () => {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: async (steps) => {
        acted.push(steps);
      },
      ...overrides,
    },
    Socket,
  );
  return { client, ws: client.ws, errors, done, acted };
}

test("malformed WebSocket JSON calls error callback instead of throwing uncaught SyntaxError", () => {
  const { ws, errors } = setup();
  ws.open();
  assert.doesNotThrow(() => ws.emit("message", Buffer.from("{bad json")));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Invalid OpenAI Realtime message/);
  assert.equal(ws.readyState, 3);
});

test("a closed or superseded Realtime request leaves the screen and callbacks alone", async () => {
  const calls = [];
  const { client, ws } = setup({
    arm: () => calls.push("arm"),
    cancel: () => calls.push("cancel"),
    status: () => calls.push("status"),
    frame: async () => calls.push("frame"),
  });
  await client.respond(client.generation - 1, "old request");
  client.close();
  await client.ask("late request");
  assert.deepEqual(calls, []);
  assert.deepEqual(ws.sent, []);
  assert.deepEqual(client.queue, []);
});

test("closing before socket open discards queued frames and sends nothing on late open", async () => {
  const { client, ws } = setup();
  await client.ask("Hello");
  assert.ok(client.queue.length > 0);
  client.close();
  ws.open();
  assert.deepEqual(ws.sent, []);
});

test("interrupting a queued request sends neither the old screen nor a cancellation on open", async () => {
  const { client, ws, errors } = setup();
  await client.ask("first");
  client.interrupt();
  ws.open();
  assert.deepEqual(
    ws.sent.map((event) => event.type),
    ["session.update"],
  );
  assert.deepEqual(errors, []);
});

test("replacing a queued request keeps live audio and only the latest prompt, image and controls", async () => {
  const frames = ["first", "latest"];
  const { client, ws, errors } = setup({
    frame: async () => frames.shift(),
    observe: async (frame) => "controls for " + frame,
  });
  client.audio(Uint8Array.of(1, 2));
  await client.ask("first request");
  client.audio(Uint8Array.of(3, 4));
  await client.ask("replacement");
  ws.open();
  assert.deepEqual(
    ws.sent.map((event) => event.type),
    [
      "session.update",
      "input_audio_buffer.append",
      "input_audio_buffer.append",
      "conversation.item.create",
      "response.create",
    ],
  );
  assert.deepEqual(
    ws.sent.slice(1, 3).map((event) => event.audio),
    ["AQI=", "AwQ="],
  );
  assert.deepEqual(ws.sent[3].item.content, [
    { type: "input_image", image_url: "latest" },
    { type: "input_text", text: "controls for latest" },
    { type: "input_text", text: "replacement" },
  ]);
  assert.equal(ws.sent[4].response.metadata.turn, "2");
  assert.deepEqual(errors, []);
});

test("a late capture failure cannot close a replacement voice turn", async () => {
  const capture = Promise.withResolvers();
  let frames = 0;
  const { ws, errors } = setup({
    frame: async () => (++frames === 2 ? capture.promise : "screen"),
  });
  ws.open();
  const speech = (event) =>
    ws.emit("message", JSON.stringify({ type: "input_audio_buffer." + event }));
  speech("speech_started");
  // Commit before the preview resolves, forcing a fresh capture.
  speech("committed");
  assert.equal(frames, 2);
  speech("speech_started");
  await tick();
  speech("committed");
  await tick();
  capture.reject(Error("Screen capture timed out."));
  await tick();
  assert.deepEqual(errors, []);
  assert.equal(ws.readyState, 1);
  assert.deepEqual(
    ws.sent
      .filter((e) => e.type === "response.create")
      .map((e) => e.response.metadata.turn),
    ["2"],
  );
});

test("a failed preview still closes the current voice turn", async () => {
  const { ws, errors } = setup({
    frame: async () => {
      throw Error("No screen");
    },
  });
  ws.open();
  ws.emit(
    "message",
    JSON.stringify({ type: "input_audio_buffer.speech_started" }),
  );
  await tick();
  assert.deepEqual(errors, ["No screen"]);
  assert.equal(ws.readyState, 3);
});

test("error event without nested error payload fails cleanly", async () => {
  const { client, ws, errors, done, acted } = setup();
  ws.open();
  await client.receive({ type: "error" });
  assert.equal(errors.length, 1);
  assert.ok(errors[0]);
  assert.deepEqual(done, []);
  assert.deepEqual(acted, []);
});

test("response.done rejects missing or non-array output without calling done or act", async () => {
  for (const response of [
    { metadata: { turn: "1" }, status: "completed" },
    { metadata: { turn: "1" }, status: "completed", output: null },
    { metadata: { turn: "1" }, status: "completed", output: {} },
    { metadata: { turn: "1" }, status: "completed", output: [null] },
  ]) {
    const { client, ws, done, acted } = setup();
    ws.open();
    await client.ask("Hi");
    await assert.rejects(
      client.receive({ type: "response.done", response }),
      /Invalid OpenAI Realtime response/,
    );
    assert.deepEqual(done, []);
    assert.deepEqual(acted, []);
  }

  const viaSocket = setup();
  viaSocket.ws.open();
  await viaSocket.client.ask("Hi");
  viaSocket.ws.emit(
    "message",
    Buffer.from(
      JSON.stringify({
        type: "response.done",
        response: { metadata: { turn: "1" }, status: "completed" },
      }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(viaSocket.errors.length, 1);
  assert.match(viaSocket.errors[0], /Invalid OpenAI Realtime response/);
  assert.deepEqual(viaSocket.done, []);
  assert.deepEqual(viaSocket.acted, []);
});

test("response.done completes normally for valid text-only responses", async () => {
  const { client, ws, done, errors, acted } = setup();
  ws.open();
  await client.ask("Hi");
  await client.receive({
    type: "response.created",
    response: { id: "r1", metadata: { turn: "1" } },
  });
  await client.receive({
    type: "response.output_text.delta",
    response_id: "r1",
    delta: "All set.",
  });
  await client.receive({
    type: "response.done",
    response: {
      metadata: { turn: "1" },
      status: "completed",
      output: [{ type: "message", role: "assistant" }],
    },
  });
  assert.deepEqual(done, ["All set."]);
  assert.deepEqual(errors, []);
  assert.deepEqual(acted, []);
});

test("malformed function_call arguments surface a clean tool error", async () => {
  const { client, ws } = setup();
  ws.open();
  await client.ask("Hi");
  await assert.rejects(
    client.receive({
      type: "response.done",
      response: {
        metadata: { turn: "1" },
        status: "completed",
        output: [
          {
            type: "function_call",
            name: "desktop",
            arguments: "null",
            call_id: "c1",
          },
        ],
      },
    }),
    /Expected 1–8 actions/,
  );
});

test("an invalid later tool cannot leak its arguments or run a partial batch", async () => {
  const { client, ws, done, acted } = setup();
  ws.open();
  await client.ask("Go down");
  const call = {
    type: "function_call",
    name: "desktop",
    call_id: "one",
    arguments: JSON.stringify({
      steps: [{ action: "scroll", effect: "none", dy: 200 }],
    }),
  };
  await assert.rejects(
    client.receive({
      type: "response.done",
      response: {
        metadata: { turn: "1" },
        status: "completed",
        output: [
          call,
          { ...call, call_id: "two", arguments: "private, broken JSON" },
        ],
      },
    }),
    { message: "Invalid tool arguments from OpenAI." },
  );
  assert.deepEqual(acted, []);
  assert.deepEqual(done, []);
});

test("Realtime connection failures use fixed messages without upstream text", () => {
  const { translate } = require("../app/i18n");
  const unreachable =
    "Could not reach OpenAI Realtime. Check your network or proxy settings.";
  const certificate =
    "Could not verify the OpenAI Realtime server certificate. Check your device clock or contact your network administrator.";
  const failed = "OpenAI Realtime connection failed. Try again.";
  const unavailable =
    "OpenAI Realtime is temporarily unavailable. Try again shortly.";
  for (const locale of ["en", "ko", "zh-Hans", "zh-Hant"]) {
    const tr = (text) => translate(locale, text);
    for (const [status, message] of [
      [401, "Check your OpenAI API key."],
      [403, "Check your OpenAI API key and access to this Realtime model."],
      [
        429,
        "OpenAI rate limit or quota reached. Check your usage and try again.",
      ],
      [500, unavailable],
      [503, unavailable],
      [404, "OpenAI Realtime refused the connection."],
    ]) {
      const { ws, errors } = setup({ tr });
      let resumed = false;
      ws.emit(
        "unexpected-response",
        {},
        { statusCode: status, resume: () => (resumed = true) },
      );
      ws.emit("error", Error("Unexpected server response: " + status));
      ws.emit("close");
      assert.ok(resumed);
      assert.deepEqual(errors, [tr(message)]);
      if (locale !== "en") assert.notEqual(tr(message), message);
    }
    for (const [error, message] of [
      [
        { code: "ENOTFOUND" },
        "Could not resolve OpenAI Realtime. Check your network and DNS.",
      ],
      [{ code: "ECONNREFUSED" }, unreachable],
      [{ code: "ECONNRESET" }, unreachable],
      [{ code: "EHOSTUNREACH" }, unreachable],
      [{ code: "CERT_HAS_EXPIRED" }, certificate],
      [{ code: "ERR_TLS_CERT_ALTNAME_INVALID" }, certificate],
      [
        { message: "Opening handshake has timed out" },
        "OpenAI Realtime connection timed out. Try again.",
      ],
      [{ code: "CERT_UNKNOWN" }, failed],
      [{}, failed],
    ]) {
      const { ws, errors } = setup({ tr });
      ws.emit(
        "error",
        Object.assign(
          Error(error.message ?? "connect 192.0.2.1:443 api.openai.com"),
          error,
        ),
      );
      assert.deepEqual(errors, [tr(message)]);
      if (locale !== "en") assert.notEqual(tr(message), message);
    }
  }
});

test("Realtime validates the completed response before spending one screen", async () => {
  const sent = [];
  const { client, ws, acted } = setup({
    bind: (frame) => async (steps) => sent.push({ frame, steps }),
  });
  ws.open();
  await client.ask("move down");
  const metadata = { turn: "1" };
  const response = { metadata, status: "completed", id: "r1" };
  const steps = [{ action: "scroll", effect: "none", dy: 200 }];
  const call = {
    type: "function_call",
    status: "completed",
    name: "desktop",
    call_id: "a",
    arguments: JSON.stringify({ steps }),
  };
  await client.receive({ type: "response.created", response });
  await client.receive({
    type: "response.output_item.done",
    response_id: "r1",
    item: call,
  });
  assert.deepEqual(sent, []);
  await assert.rejects(
    client.receive({
      type: "response.done",
      response: { ...response, output: [call, { ...call, call_id: "b" }] },
    }),
    /new screen/,
  );
  assert.deepEqual(sent, []);
  await client.ask("move down");
  await client.receive({
    type: "response.done",
    response: { metadata: { turn: "2" }, status: "completed", output: [call] },
  });
  assert.deepEqual(acted, []);
  assert.deepEqual(sent, [{ frame: "data:image/jpeg;base64,AA==", steps }]);
  client.close();
});

test("instructions name the folder record saves to on each system", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const file = require.resolve("../app/realtime");
  const folder = (value) => {
    Object.defineProperty(process, "platform", { value });
    delete require.cache[file];
    try {
      return /record saves a WebM in (\w+)\./.exec(
        require("../app/realtime").instructions,
      )?.[1];
    } finally {
      Object.defineProperty(process, "platform", platform);
      delete require.cache[file];
    }
  };
  // The app saves to app.getPath("videos"), which is Movies on a Mac.
  assert.equal(folder("darwin"), "Movies");
  assert.equal(folder("win32"), "Videos");
  assert.equal(folder("linux"), "Videos");
});

test("Realtime restricts a control click to the opted-in screen binding", async () => {
  for (const shared of [true, false]) {
    const sent = [];
    const steps = [
      { action: "click_control", ref: "c111111111111-1", effect: "none" },
    ];
    const { client, ws, acted } = setup({
      controlRefs: shared,
      observe: async () => (shared ? "Latest control" : ""),
      bind: () => async (batch) => sent.push(batch),
      zoom: assert.fail,
    });
    ws.open();
    const schema = JSON.stringify(ws.sent[0].session.tools);
    assert.equal(schema.includes("click_control"), shared);
    assert.doesNotMatch(schema, /"zoom"/);
    await client.ask("Select the menu");
    const request = client.receive({
      type: "response.done",
      response: {
        metadata: { turn: "1" },
        status: "completed",
        output: [
          {
            type: "function_call",
            status: "completed",
            name: "desktop",
            call_id: "ref",
            arguments: JSON.stringify({ steps }),
          },
        ],
      },
    });
    if (shared) await request;
    else await assert.rejects(request, /Unsupported action/);
    assert.deepEqual(sent, shared ? [steps] : []);
    assert.deepEqual(acted, []);
    client.close();
  }
});
