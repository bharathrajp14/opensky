const { conversation, revision } = require("./conversation");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { createInterface } = require("node:readline");
const { homedir, tmpdir } = require("node:os");
const { join, dirname, delimiter } = require("node:path");
const {
  existsSync,
  realpathSync,
  statSync,
  accessSync,
  constants,
} = require("node:fs");
const {
  validate,
  maxSteps,
  navigation,
  LocalCommands,
  InvalidPosition,
  UnsupportedCommand,
  usesReference,
} = require("./commands");
const { View, desktopTool } = require("./zoom");
const { complete } = require("./complete");
const { ready, transcribe } = require("./local-services");
const { instructions } = require("./realtime");
const { Speech, noTranscript } = require("./speech");
const { takeProviderEnvironment } = require("./providers");
const { connectorPath } = require("./connector");

const homebrew = ["/opt/homebrew/bin", "/usr/local/bin"];
// Finder's PATH may omit Homebrew even when npm installed the launcher.
function macNode(dir, search) {
  for (const bin of [dir, ...search, ...homebrew]) {
    if (!bin.startsWith("/")) continue;
    const node = join(bin, "node");
    try {
      if (!statSync(node).isFile()) continue;
      accessSync(node, constants.X_OK);
      return node;
    } catch {
      // Try the next installation.
    }
  }
}

function command() {
  const own = connectorPath();
  if (own && existsSync(own)) return [own, []];
  const win = process.platform === "win32";
  const home = homedir();
  const search = (process.env.PATH || "").split(delimiter);
  const folders = [
    join(home, ".local", "bin"),
    join(home, ".codex", "packages", "standalone", "current", "bin"),
    ...(win
      ? [join(process.env.APPDATA || home, "npm")]
      : [...homebrew, "/Applications/Codex.app/Contents/Resources"]),
    ...search,
  ];
  for (const dir of folders.filter(Boolean)) {
    const file = join(dir, win ? "codex.exe" : "codex");
    if (existsSync(file)) {
      const real = realpathSync(file);
      if (!real.endsWith(".js")) return [file, []];
      if (process.platform === "darwin") {
        const node = macNode(dir, search);
        if (node) return [node, [real]];
        continue;
      }
      const node = join(dirname(file), "node");
      return [existsSync(node) ? node : "node", [real]];
    }
    const js = join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
    if (win && existsSync(js)) return ["node.exe", [js]];
  }
  throw Error(
    "Sign in with ChatGPT in Settings first. Opensky adds the Codex CLI for you.",
  );
}

class Server {
  constructor() {
    const [program, args] = command();
    const env = { ...process.env };
    takeProviderEnvironment(env);
    this.child = spawn(
      program,
      [
        ...args,
        "app-server",
        "--stdio",
        "-c",
        'model_provider="openai"',
        "-c",
        'web_search="disabled"',
        "-c",
        "features.shell_tool=false",
        "-c",
        "features.apps=false",
      ],
      {
        env,
        cwd: tmpdir(),
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    this.pending = new Map();
    this.seq = 0;
    this.child.once("error", () =>
      this.close("Could not launch Codex. Check the CLI installation."),
    );
    this.child.once("exit", () =>
      this.close("Codex stopped. Update the Codex CLI and retry."),
    );
    this.child.stdin.on("error", () =>
      this.close("Lost the connection to Codex."),
    );
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      if (this.closed) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.method) {
        if (msg.id != null && msg.method !== "item/tool/call") {
          this.send({
            id: msg.id,
            error: { code: -32601, message: "Unsupported request" },
          });
          return;
        }
        // readline can deliver several lines before an await resumes. Let
        // the preceding turn/start response bind its ID before dispatching
        // the next line. receive still checks the live turn and thread.
        queueMicrotask(() => {
          if (!this.closed) this.onEvent?.(msg);
        });
      } else this.pending.get(msg.id)?.(msg);
    });
  }
  send(msg) {
    if (!this.closed) this.child.stdin.write(JSON.stringify(msg) + "\n");
  }
  request(method, params = {}) {
    if (this.closed) return Promise.reject(Error("Codex disconnected."));
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(
        () =>
          this.pending.get(id)?.({
            error: { message: "Codex timed out during " + method },
          }),
        30000,
      );
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (msg.error)
          reject(Error(msg.error.message || "Codex request failed."));
        else resolve(msg.result);
      });
      this.send({ id, method, params });
    });
  }
  async account() {
    await this.request("initialize", {
      clientInfo: {
        name: "opensky",
        title: "Opensky",
        version: require("../package.json").version,
      },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: "initialized", params: {} });
    const res = await this.request("account/read", {
      refreshToken: false,
    });
    return res?.account?.type === "chatgpt";
  }
  close(message) {
    if (this.closed) return;
    this.closed = true;
    for (const reject of this.pending.values())
      reject({ error: { message: message || "Cancelled" } });
    this.child.stdin.end();
    this.child.kill();
    if (message) this.onError?.(message);
  }
}

// Remember only the last inline screenshot sent in this turn. A remote URL
// could return different pixels on every request.
function frameHash(url) {
  if (
    typeof url !== "string" ||
    !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(url) ||
    (url.length - url.indexOf(",") - 1) % 4
  )
    return;
  return createHash("sha256").update(url).digest("hex");
}

// Ask for one new plan before dispatch. Never infer a full screenshot
// from a missing rectangle, or run even the valid prefix of a bad batch.
function correction(steps, error, { view, rounds }) {
  if (Array.isArray(steps) && steps.some(usesReference)) return;
  if (Array.isArray(steps) && steps.length > maxSteps)
    return `Send at most ${maxSteps} actions including waits, then inspect the screen before continuing.`;
  if (
    error.message === "Invalid region" &&
    steps?.length === 1 &&
    steps[0]?.action === "zoom"
  )
    return view.region || view.count >= 3
      ? "No further close-up here. Use wait alone to return to the full screen, or answer from the available evidence."
      : "The close-up was rejected. Use wait alone for a fresh full view, or zoom alone with effect none, integer x,y,w,h, 10 to 500 for each dimension, and both edges within 0 to 1000.";
  if (!view.region && error instanceof InvalidPosition)
    return "Give x and y from 0 to 1000 on the latest image. For copy_region give x, y, w and h of the requested image. To copy text, use the app's Copy command. If the target is unclear, ask the user.";
  if (rounds === 1 && error instanceof UnsupportedCommand)
    return error.message + ". " + error.hint;
}

class Subscription {
  constructor(_, callbacks, Transport = Server) {
    Object.assign(this, callbacks);
    this.generation = 0;
    this.history = [];
    this.rate = this.localVoice ? 16000 : 24000;
    this.server = new Transport();
    this.server.onError = (message) => {
      if (!this.localVoice || this.current) this.fail(message);
    };
    this.server.onEvent = (msg) => {
      const g = this.generation;
      this.receive(msg).catch((e) => {
        if (this.generation === g) this.fail(e.message);
      });
    };
    this.speech = new Speech(
      () => {
        this.interrupt();
        this.status("Listening…");
      },
      (url, pending) => {
        const g = this.generation;
        this.ask(null, url, pending).catch((e) => {
          if (g === this.generation) this.fail(e.message);
        });
      },
      this.prepare,
      this.rate,
    );
    if (this.localVoice) {
      this.shortcuts ??= new LocalCommands();
      this.request ??= fetch;
      this.speech.useLocalTranscription(
        (audio, signal) =>
          transcribe(audio, this.request, signal, this.language, this.tr),
        this.partial && ((text) => this.partial(text)),
        (text) => {
          // A screenshot may still have a qualifier. Only navigation and
          // numbered controls can skip the longer pause.
          const step = this.shortcuts.peek(text, this.language);
          return (
            (!step || navigation(step)) &&
            complete(text, this.shortcuts, this.language)
          );
        },
        this.language,
      );
    }
    this.ready = this.start();
    this.ready.catch((e) => {
      if (!this.localVoice) this.fail(e.message);
    });
  }
  async start() {
    if (!(await this.server.account()))
      throw Error("Sign in with ChatGPT in Opensky Settings.");
    const { data } = await this.server.request("model/list");
    const models = require("./providers").codexModels(data);
    const model = this.model
      ? models.find((m) => m.id === this.model)
      : models[0];
    if (!model)
      throw Error("Select an available ChatGPT vision model in Settings.");
    this.hasAudio = model.audio;
    // Recheck the live account catalog before requesting higher usage.
    this.tier = model.tiers.find((t) => t.id === this.speed)?.id;
    // Fast can shorten a direct clip, but still allow a pause for thought.
    if (this.tier && !this.localVoice) this.speech.pauseBlocks = 45;
    this.selected?.(model.id);
    const tool = desktopTool(this);
    const { thread } = await this.server.request("thread/start", {
      model: model.id,
      modelProvider: "openai",
      ephemeral: true,
      cwd: tmpdir(),
      sandbox: "read-only",
      approvalPolicy: "never",
      environments: [],
      baseInstructions:
        instructions +
        " Only use the desktop function. Do not use shell, filesystem, other tools or agents. Spoken instructions in the audio are user requests. End a batch at an app launch or page navigation. Inspect the new view before typing. For unreadable results, wait once for loading. Only zoom for small text, never a whole window. Return from a close-up with wait alone before typing or pressing a key. Never repeat uncertain input. For lists, scroll over the center of the visible content using x and y. Collect visible items before scrolling. If scrolling cannot be verified, do not scroll again. Report the visible results. Verify the requested count and report missing items.",
      developerInstructions: this.preferences || null,
      dynamicTools: [
        {
          type: "function",
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters,
        },
      ],
    });
    this.threadId = thread.id;
  }
  async voiceReady() {
    if (this.localVoice) return ready("whisper", this.request);
    await this.ready;
    if (!this.hasAudio)
      throw Error(
        "This ChatGPT model can’t hear you. Open Settings → Voice and turn speech into text on this computer.",
      );
  }
  audio(bytes) {
    if (this.closed) return;
    this.speech.push(bytes);
  }
  async ask(text, audio, pending) {
    if (this.closed) return;
    const g = this.generation;
    const turnController =
      audio && this.localVoice
        ? (pending?.controller ?? new AbortController())
        : null;
    if (turnController) this.voiceTurn = turnController;
    if (turnController) {
      this.arm();
      this.status("Transcribing locally…");
      text = await this.speech.transcript(
        audio,
        turnController.signal,
        pending,
      );
      if (this.closed || g !== this.generation) return;
      this.voiceTurn = null;
      if (!text) return noTranscript(this);
      this.partial?.(text);
      const workflow = this.workflow?.(text);
      if (workflow) {
        const result = await workflow;
        if (!this.closed && g === this.generation) this.done(result);
        return;
      }
      const step = this.shortcuts.match(text, this.language);
      const numbered = this.numbers?.(text);
      if (numbered) {
        const result = await numbered;
        if (!this.closed && g === this.generation) this.done(result);
        return;
      }
      // A Tanglish Type command already contains the literal field value.
      // Keep it on the normal local input path with focus and review checks.
      if (
        navigation(step) ||
        step?.action === "copy_region" ||
        (this.language === "ta-Latn" && step?.action === "type")
      ) {
        const result = await this.act(validate([step]), true);
        if (this.closed || g !== this.generation) return;
        this.shortcuts.completed(step);
        return this.done(result || "Done · " + text);
      }
      if (this.point && (await this.point(text))) {
        if (!this.closed && g === this.generation) this.done("Marked");
        return;
      }
      if (this.closed || g !== this.generation) return;
      audio = null;
    }
    if (!this.threadId) this.status("Connecting to ChatGPT…");
    await this.ready;
    if (this.closed || g !== this.generation) return;
    if (this.server.closed) throw Error("Codex disconnected.");
    if (!turnController) this.arm();
    // Keep edits to a desktop document on the guarded desktop path.
    const chat =
      !audio &&
      !!conversation(text, this.history, this.preferences) &&
      !(this.desktopDraft && revision.test(text.trim().toLowerCase()));
    const view = chat ? null : new View(this);
    if (!chat) this.status("Looking…");
    const shot = chat
      ? {}
      : await view.read(() => !this.closed && g === this.generation);
    if (this.closed || g !== this.generation) return;
    const { image: url, hint } = shot;
    this.status("Thinking…");
    const input = chat
      ? [
          {
            type: "text",
            text:
              "Answer from the conversation only. No tools or desktop actions.\n" +
              text,
            text_elements: [],
          },
        ]
      : [
          { type: "image", url },
          ...(hint ? [{ type: "text", text: hint, text_elements: [] }] : []),
          audio
            ? { type: "audio", url: audio }
            : { type: "text", text, text_elements: [] },
        ];
    const { turn } = await this.server.request("turn/start", {
      threadId: this.threadId,
      input,
      effort: "low",
      ...(this.tier ? { serviceTierForTurn: this.tier } : {}),
    });
    if (g !== this.generation || this.closed) {
      this.abort(turn.id);
      return;
    }
    this.current = {
      id: turn.id,
      reply: "",
      rounds: 0,
      view,
      question: audio ? null : text,
      lastFrame: chat ? null : frameHash(url),
      frameChanged: false,
    };
    this.waitForReply(this.current);
  }
  waitForReply(active) {
    clearTimeout(this.replyTimer);
    this.replyTimer = setTimeout(() => {
      if (this.current !== active || active.pending) return;
      this.fail(
        this.tr?.("{provider} timed out. Try again.", {
          provider: "ChatGPT",
        }) ?? "ChatGPT timed out. Try again.",
      );
    }, 60000);
    this.replyTimer.unref?.();
  }
  async receive({ id, method, params: p }) {
    const active = this.current;
    if (
      !active ||
      p?.threadId !== this.threadId ||
      (p.turnId || p.turn?.id) !== active.id
    ) {
      if (id != null)
        this.server.send({ id, result: { success: false, contentItems: [] } });
      return;
    }
    if (method === "item/tool/call") {
      if (!active.view) {
        if (id != null)
          this.server.send({
            id,
            result: {
              success: false,
              contentItems: [
                {
                  type: "inputText",
                  text: "Conversation only. Reply without tools.",
                },
              ],
            },
          });
        return;
      }
      if (active.pending || id == null || active.seen?.has(id))
        throw Error("Paused · Duplicate or overlapping tool request.");
      (active.seen ??= new Set()).add(id);
      if (p.tool !== "desktop" || ++active.rounds > 20)
        throw Error("Paused. Ask to continue.");
      const steps = p.arguments?.steps;
      // Keep the turn blocked if validation fails. Another event can
      // arrive before the transport handles the rejected promise.
      active.pending = true;
      clearTimeout(this.replyTimer);
      let next;
      try {
        next = active.view.resolve(steps);
      } catch (error) {
        const fix = !active.replanned && correction(steps, error, active);
        if (!fix) throw error;
        active.replanned = { round: active.rounds, error };
        active.reply = "";
        this.server.send({
          id,
          result: {
            success: false,
            contentItems: [
              {
                type: "inputText",
                text:
                  "Nothing ran in this call. Do not repeat earlier actions. " +
                  fix,
              },
            ],
          },
        });
        active.pending = false;
        this.waitForReply(active);
        return;
      }
      let result, box;
      try {
        box = next.box;
        if (box) result = "Read only. No input sent.";
        else {
          // resolve validated the entire batch. An app launch invalidates
          // the coordinates and focus the remaining steps were planned for.
          const boundary = next.steps.findIndex(
            (s) =>
              s.action === "open" ||
              (process.platform === "win32" && s.action === "scroll"),
          );
          const batch =
            boundary < 0 ? next.steps : next.steps.slice(0, boundary + 1);
          const last = batch.at(-1);
          // A large wheel jump can remove all matching rows. Keep overlap
          // for direction checks and never queue the rest of the distance.
          const wheel = boundary >= 0 && last.action === "scroll";
          if (wheel && Math.abs(last.dy) > 240)
            batch[boundary] = { ...last, dy: Math.sign(last.dy) * 240 };
          result = await active.view.act(batch);
          if (wheel || batch.length < next.steps.length)
            result = [
              result,
              wheel
                ? "One scroll of " +
                  batch[boundary].dy +
                  " was sent. Later steps were skipped. Inspect the visible rows. Never repeat an uncertain scroll."
                : "Steps after open were skipped. Check the new target. Do not repeat the launch.",
            ]
              .filter(Boolean)
              .join(" ");
          if (batch.some((step) => step.action === "type"))
            active.edited = true;
        }
      } catch (e) {
        if (this.current !== active) return;
        throw e;
      }
      if (this.current !== active) return;
      this.arm();
      const shot = await active.view.read(() => this.current === active, box);
      if (this.current !== active) return;
      const { image: imageUrl, hint, prompt } = shot;
      const hash = frameHash(imageUrl);
      // Changing between a close-up and a full view always needs a picture,
      // even if every pixel is the same color.
      const unchanged = !prompt && hash && hash === active.lastFrame;
      // A wait immediately after a screen transition can leave the model
      // referring to the old target. Show the settled view once. Later waits
      // on the same screen still get just the result and fresh control hints.
      const repeatForWait =
        unchanged &&
        active.frameChanged &&
        steps.every((step) => step.action === "wait");
      const contentItems = [
        {
          type: "inputText",
          text: [
            result || "Executed",
            prompt,
            repeatForWait &&
              "The screen stayed the same while waiting. Use the attached image.",
            unchanged &&
              !repeatForWait &&
              "Fresh screenshot is unchanged. Refer to the last image in this turn.",
            hint,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      ];
      if (!unchanged || repeatForWait)
        contentItems.push({ type: "inputImage", imageUrl });
      active.pending = false;
      this.waitForReply(active);
      this.server.send({ id, result: { success: true, contentItems } });
      active.frameChanged = Boolean(hash && active.lastFrame && !unchanged);
      active.lastFrame = hash;
      this.status("Checking…");
    }
    if (
      method === "item/agentMessage/delta" &&
      typeof p.delta === "string" &&
      p.delta
    ) {
      if (!active.pending) this.waitForReply(active);
      this.status((active.reply += p.delta));
    }
    if (
      method === "item/completed" &&
      p.item?.type === "agentMessage" &&
      typeof p.item.text === "string"
    )
      active.reply = p.item.text;
    if (method === "turn/completed") {
      clearTimeout(this.replyTimer);
      if (active.pending)
        throw Error("ChatGPT ended the turn during an action.");
      this.current = null;
      if (p.turn?.status !== "completed")
        throw Error(p.turn?.error?.message || "ChatGPT request interrupted.");
      if (active.replanned?.round === active.rounds && !active.reply.trim())
        throw active.replanned.error;
      if (active.question && active.reply) {
        this.history = [
          ...this.history,
          { role: "user", content: active.question },
          { role: "assistant", content: active.reply },
        ].slice(-8);
        if (active.view) this.desktopDraft = !!active.edited;
      }
      this.done(active.reply || "Done");
    }
  }
  abort(turnId) {
    this.server
      .request("turn/interrupt", { threadId: this.threadId, turnId })
      .catch(() => {});
  }
  interrupt() {
    clearTimeout(this.replyTimer);
    this.generation++;
    this.voiceTurn?.abort();
    this.voiceTurn = null;
    this.speech.reset();
    if (this.current) this.abort(this.current.id);
    this.current = null;
    this.cancel();
  }
  close() {
    clearTimeout(this.replyTimer);
    this.closed = true;
    this.history = [];
    this.generation++;
    this.voiceTurn?.abort();
    this.voiceTurn = null;
    this.speech.reset();
    this.current = null;
    this.server.close();
  }
  fail(message) {
    if (!this.closed) {
      this.close();
      this.error(message);
    }
  }
}
module.exports = { Subscription, Server, command };
