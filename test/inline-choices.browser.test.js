import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A page that lays out a question's options as its own cards marks them, and those cards are the
// answer, in a real browser through the real chrome and server, in his window and on a phone: a
// click, a tap or the keyboard picks one, Send sits right after them, and the agent's next poll
// hands over the option exactly as the page declared it. The question card steps aside for it.
// What a reader and a screen reader get is read from the chrome's accessibility snapshot.
const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// npm's shim for a CLI on Windows is a .cmd, which node starts only through a shell, so there the
// CLI's own script runs under node.
function resolveCommand(command) {
  if (process.platform !== "win32") return { file: command, prefix: [] };
  for (const folder of (process.env.PATH || "").split(path.delimiter)) {
    const manifest = path.join(folder, "node_modules", command, "package.json");
    if (!existsSync(manifest)) continue;
    const { bin } = JSON.parse(readFileSync(manifest, "utf8"));
    const script = typeof bin === "string" ? bin : bin[command];
    return { file: process.execPath, prefix: [path.join(folder, "node_modules", command, script)] };
  }
  return { file: command, prefix: [] };
}

function run(command, args, env, timeout = 60_000) {
  const { file, prefix } = resolveCommand(command);
  const result = spawnSync(file, [...prefix, ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return `${result.stdout || ""}${result.stderr || ""}`;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port: 0, host: "127.0.0.1" }, () => resolve(undefined));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to allocate a TCP port");
  await new Promise((resolve) => server.close(() => resolve(undefined)));
  return address.port;
}

const QUESTION = "How long should a failed sync keep retrying?";
const ARTIFACT = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Inline choices fixture</title>
<style>html,body{background:#fff;color:#111}body{margin:0;padding:24px;font-family:system-ui,sans-serif}.options{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}.option{border:1px solid #bbb;border-radius:10px;padding:12px 14px}.option h3{margin:0 0 6px;font-size:16px}.option p{margin:0;color:#555}</style>
</head><body>
<h1>Retry window</h1>
<section>
<h2>How long a failed sync keeps retrying</h2>
<p>After the window the sync stops and calls for help.</p>
<script type="application/json" data-lavish-choices>{"id":"retry-window","question":${JSON.stringify(QUESTION)},"options":["One hour","One day","One week"],"recommended":"One day"}</script>
<div class="options" data-lavish-choices-for="retry-window">
<div class="option" data-lavish-choice="One hour"><h3>One hour</h3><p>Fastest alert, more false alarms.</p></div>
<div class="option" data-lavish-choice="One day"><h3>One day</h3><p>Rides out an outage overnight.</p></div>
<div class="option" data-lavish-choice="One week"><h3>One week</h3><p>Quietest, a real failure waits days.</p></div>
</div>
</section>
</body></html>`;

test(
  "a page's marked choices are the answer, picked and sent in line",
  { skip: !runBrowserE2e, timeout: 600_000 },
  async (t) => {
    const temp = await realpath(await mkdtemp(path.join(tmpdir(), "lavish-inline-choices-")));
    const port = await freePort();
    const lavishEnv = {
      LAVISH_AXI_PORT: String(port),
      LAVISH_AXI_STATE_DIR: path.join(temp, "state"),
      LAVISH_AXI_NO_OPEN: "1",
      LAVISH_AXI_TELEMETRY: "0",
      LAVISH_AXI_HOST: "127.0.0.1",
      LAVISH_AXI_LINK_HOST: "127.0.0.1",
    };
    const chromeEnv = {
      CHROME_DEVTOOLS_AXI_SESSION: `lavish-inline-choices-${process.pid}`,
      CHROME_DEVTOOLS_AXI_USER_DATA_DIR: path.join(temp, "chrome"),
    };

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const snapshot = () => run("chrome-devtools-axi", ["snapshot", "--full"], chromeEnv);
    const lineOf = (shot, pattern) => shot.split("\n").find((candidate) => pattern.test(candidate)) || "";

    // Snapshot refs go stale after every action, so each click resolves a fresh one.
    function click(pattern) {
      const shot = snapshot();
      const line = lineOf(shot, pattern);
      assert.ok(line, `no snapshot line matching ${pattern}:\n${shot}`);
      run("chrome-devtools-axi", ["click", `@${line.trim().split(/\s+/)[0].replace(/^uid=/, "")}`], chromeEnv);
    }

    // The page as a reader and a screen reader find it, read once the step has had time to land
    // and read again a few times at most, a few seconds apart, until it is in the state the step
    // waits for.
    /** @param {(seen: any) => boolean} [isReady] */
    async function look(isReady = () => true, reads = 3) {
      for (let read = 1; ; read += 1) {
        await wait(2500);
        const shot = snapshot();
        const radio = (name) => lineOf(shot, new RegExp(`radio "${name}\\b`));
        const send = lineOf(shot, /button "Send"/);
        const seen = {
          // The snapshot prunes the group itself, so it shows as the page's cards, each a radio.
          radios: shot.split("\n").filter((candidate) => / radio "/.test(candidate)).length,
          checked: ["One hour", "One day", "One week"].filter((name) => /\bchecked\b/.test(radio(name))),
          send: send ? (/\bdisabled\b/.test(send) ? "disabled" : "enabled") : "absent",
          questionCard: /\basks\b/.test(shot) || /radio "Other/.test(shot),
        };
        if (isReady(seen) || read >= reads) return seen;
      }
    }

    // What the agent's next poll is handed, read as the supervisor reads it.
    async function poll(artifact) {
      const response = await fetch(
        `http://127.0.0.1:${port}/api/poll?file=${encodeURIComponent(artifact)}&timeoutMs=30000`,
      );
      assert.equal(response.status, 200);
      const feedback = await response.json();
      assert.equal(feedback.status, "feedback", JSON.stringify(feedback));
      return feedback.prompts.map((prompt) => ({ prompt: prompt.prompt, tag: prompt.tag, text: prompt.text }));
    }

    async function open(viewport, file) {
      const artifact = path.join(temp, file);
      await writeFile(artifact, ARTIFACT);
      const output = run(process.execPath, ["bin/lavish-axi.js", artifact, "--no-open"], lavishEnv);
      const url = output.match(/url:\s*"([^"]+)"/)?.[1];
      assert.ok(url, output);
      run("chrome-devtools-axi", ["emulate", "--viewport", viewport], chromeEnv);
      run("chrome-devtools-axi", ["open", url], chromeEnv);
      const opened = await look((seen) => seen.radios === 3, 8);
      return { artifact, opened };
    }

    try {
      // A fresh browser has no page to act on, so it opens a blank one first; emulation needs one too.
      run("chrome-devtools-axi", ["open", "data:text/html,"], chromeEnv);

      await t.test("in his window, a click picks and the keyboard alone moves and sends", async () => {
        const { artifact, opened } = await open("1440x900x1", "inline-window.html");
        click(/radio "One week\b/);
        const clicked = await look((seen) => seen.checked.length === 1);
        // The click left the focus on the picked card: the arrows move the pick, Tab reaches Send.
        run("chrome-devtools-axi", ["press", "ArrowLeft"], chromeEnv);
        const moved = await look((seen) => seen.checked[0] === "One day");
        run("chrome-devtools-axi", ["press", "Tab"], chromeEnv);
        run("chrome-devtools-axi", ["press", "Enter"], chromeEnv);
        const prompts = await poll(artifact);
        const sent = await look((seen) => seen.send === "absent");
        assert.deepEqual(
          { opened, clicked: clicked.checked, sendAfterPick: clicked.send, moved: moved.checked, prompts, sent },
          {
            opened: { radios: 3, checked: [], send: "disabled", questionCard: false },
            clicked: ["One week"],
            sendAfterPick: "enabled",
            moved: ["One day"],
            prompts: [{ prompt: "One day", tag: "choice", text: QUESTION }],
            sent: { radios: 3, checked: ["One day"], send: "absent", questionCard: false },
          },
        );
      });

      await t.test("on a phone, a tap picks and Send sends it", async () => {
        const { artifact, opened } = await open("375x812x3,mobile,touch", "inline-phone.html");
        click(/radio "One hour\b/);
        const tapped = await look((seen) => seen.checked.length === 1);
        click(/button "Send"/);
        const prompts = await poll(artifact);
        assert.deepEqual(
          { opened, tapped: tapped.checked, prompts },
          {
            opened: { radios: 3, checked: [], send: "disabled", questionCard: false },
            tapped: ["One hour"],
            prompts: [{ prompt: "One hour", tag: "choice", text: QUESTION }],
          },
        );
      });
    } finally {
      run(process.execPath, ["bin/lavish-axi.js", "stop", "--port", String(port)], lavishEnv, 15_000);
      run("chrome-devtools-axi", ["stop"], chromeEnv);
      // Windows keeps the profile's lockfile a moment after Chrome exits.
      await rm(temp, { recursive: true, force: true, maxRetries: 10 });
    }
  },
);
