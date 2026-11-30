import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildAcpArgv } from "../src/acp.ts";
import { bridgeToolName } from "../src/bridge/names.ts";
import { DefaultAgent, DEFAULT_AGENT_SERVER, readAgentMode } from "../src/default-agent.ts";

const linux = { skip: process.platform !== "linux" };
const tool = { name: "image-inspector:" + "details".repeat(10), description: "Inspect a structured image request.",
  parameters: { type: "object", properties: { config: { type: "object", properties: { quality: { enum: ["high", "low"] } } } } } };
const alias = bridgeToolName(DEFAULT_AGENT_SERVER, tool.name, "");
const png = Buffer.from("89504e470d0a1a0a", "hex");
const json = async file => JSON.parse(await readFile(file, "utf8"));

async function fixture(t, summary = false) {
  const root = await mkdtemp(join(tmpdir(), "pi-default-agent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = new DefaultAgent(join(root, "state with ' quotes"), summary);
  await agent.prepare();
  const policyDir = dirname(agent.settingsFile);
  return { root, agent, check(name, args, conversationId = "current") {
    return decision(JSON.stringify({ conversationId, toolCall: { name, args } }));
  }, decision };

  function decision(input) {
    const result = spawnSync(process.execPath, [join(policyDir, "gate.mjs"), join(policyDir, "active.json")], {
      input, encoding: "utf8", timeout: 4000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).decision;
  }
}

async function put(file, data = png) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, data, { mode: 0o600 });
  return file;
}

test("agent mode is explicitly opt-in and rejects unknown values", t => {
  const previous = process.env.AGY_ACP_AGENT_MODE;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_ACP_AGENT_MODE;
    else process.env.AGY_ACP_AGENT_MODE = previous;
  });
  delete process.env.AGY_ACP_AGENT_MODE;
  assert.equal(readAgentMode(), "custom");
  process.env.AGY_ACP_AGENT_MODE = "default";
  assert.equal(readAgentMode(), "default");
  assert.equal(readAgentMode("custom"), "custom");
  assert.throws(() => readAgentMode("unsafe"), /AGY_ACP_AGENT_MODE/);
});

test("settings denies are independent of the catch-all hook; argv keeps both in the stock process", linux, async t => {
  const { agent } = await fixture(t);
  const { permissions } = await json(agent.settingsFile);
  for (const rule of ["command(*)", "unsandboxed(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)"]) {
    assert.ok(permissions.deny.includes(rule), rule);
  }
  assert.ok(permissions.deny.includes(`read_file(${join(agent.geminiDir, "antigravity-cli", "antigravity-oauth-token")})`));
  assert.ok(permissions.allow.includes(`mcp(${DEFAULT_AGENT_SERVER}/*)`));
  assert.ok(permissions.allow.includes(`read_file(${agent.archiveDirectory})`));
  assert.ok(!permissions.allow.includes("read_file(*)"));
  const hooks = await json(join(agent.geminiDir, "antigravity-cli", "hooks.json"));
  const [gate] = hooks["pi-acp-default-gate"].PreToolUse;
  assert.equal(gate.matcher, "*");
  assert.equal(gate.hooks[0].type, "command");
  assert.match(gate.hooks[0].command, /gate\.mjs.*active\.json/);
  const command = gate.hooks[0].command.replace("/pi-node", `'${process.execPath.replaceAll("'", "'\\''")}'`);
  const output = spawnSync("sh", ["-c", command], { input: "{}", encoding: "utf8", timeout: 4000 });
  assert.equal(output.status, 0, output.stderr);
  assert.equal(JSON.parse(output.stdout).decision, "deny");
  assert.deepEqual(buildAcpArgv({ geminiDir: agent.geminiDir, defaultAgentSettings: agent.settingsFile, processPerSession: true }), [
    `--settings=${agent.settingsFile}`, "acp", "--disable-telemetry", "--include-default-customizations=true", `--gemini-dir=${agent.geminiDir}`,
  ]);
  assert.deepEqual(buildAcpArgv({ geminiDir: agent.geminiDir, agent: "acp-agent", processPerSession: true }).slice(-2), [
    "--agent=acp-agent", "--process-per-session",
  ]);
});

test("PreToolUse accepts only exact, currently published Pi MCP aliases", linux, async t => {
  const { agent, check, decision } = await fixture(t);
  const input = { ServerName: DEFAULT_AGENT_SERVER, ToolName: alias, Arguments: { config: { quality: "high" } } };
  assert.equal(check("call_mcp_tool", input), "deny", "no host binding yet");
  await agent.bind("current", [tool]);
  for (const name of ["call_mcp_tool", "mcp_tool", `mcp_${DEFAULT_AGENT_SERVER}_${alias}`]) {
    assert.equal(check(name, input), "allow", name);
  }
  assert.equal(check("call_mcp_tool", { ...input, ServerName: "foreign" }), "deny");
  assert.equal(check("call_mcp_tool", { ...input, ToolName: tool.name }), "deny");
  assert.equal(check(`mcp_${DEFAULT_AGENT_SERVER}_unknown`, input), "deny");
  assert.equal(check("call_mcp_tool", input, "foreign"), "deny");
  assert.equal(decision("{invalid"), "deny");
  assert.equal(decision(JSON.stringify({ conversationId: "current" })), "deny");
  await agent.bind("current", []);
  assert.equal(check("call_mcp_tool", input), "deny", "alias removed on warm refresh");
});

test("native reads admit canonical archives and valid images only from the bound conversation", linux, async t => {
  const { root, agent, check } = await fixture(t);
  const brain = join(agent.geminiDir, "antigravity-cli", "brain");
  const steps = id => join(brain, id, ".system_generated", "steps", "1");
  const current = steps("current");
  const image = await put(join(current, "media_0.png"));
  const otherImage = await put(join(steps("foreign"), "media_0.png"));
  const archive = await put(join(agent.archiveDirectory, "tool-output", `${randomUUID()}.txt`), "Pi produced this archive");
  const otherArchive = await put(join(root, "tool-output", `${randomUUID()}.txt`), "another runtime's archive");
  const mislabeled = await put(join(current, "media_1.png"), "not an image");
  const wrongSuffix = await put(join(current, "media_2.txt"));
  const tooLarge = await put(join(current, "media_3.png"));
  await truncate(tooLarge, 20 * 1024 * 1024 + 1);
  const wrongLocation = await put(join(brain, "current", "media_4.png"));
  const nameLink = join(current, "media_5.png");
  await symlink(otherImage, nameLink);
  const stepLink = join(dirname(current), "2");
  await symlink(steps("foreign"), stepLink);
  const hardLink = join(current, "media_6.png");
  await link(otherImage, hardLink);
  const directory = join(current, "media_7.png");
  await mkdir(directory);
  const fifo = join(current, "media_8.png");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  assert.equal(check("read_file", { Path: image }), "deny");
  await agent.bind("current", []);
  assert.equal(check("read_file", { Path: image }), "allow");
  assert.equal(check("view_file", { AbsolutePath: image }), "allow");
  assert.equal(check("read_file", { Path: archive }), "allow");
  for (const [extension, signature] of [["jpg", "ffd8ff"], ["gif", "474946383961"], ["webp", "524946460000000057454250"]]) {
    const file = await put(join(current, `media_${extension}.${extension}`), Buffer.from(signature, "hex"));
    assert.equal(check("read_file", { Path: file }), "allow", extension);
  }
  for (const file of [otherImage, otherArchive, mislabeled, wrongSuffix, tooLarge, wrongLocation, nameLink, hardLink,
    join(stepLink, "media_0.png"), directory, fifo, `${current}/../1/media_0.png`, "media_0.png", agent.settingsFile]) {
    assert.equal(check("read_file", { Path: file }), "deny", file);
  }
  for (const name of ["write_file", "replace_file_content", "edit_file", "run_command", "read_url", "browser_subagent"]) {
    assert.equal(check(name, { Path: image }), "deny", name);
  }
  await rm(hardLink);
  await agent.bind("foreign", []);
  assert.equal(check("read_file", { Path: otherImage }, "foreign"), "allow");
  assert.equal(check("read_file", { Path: image }, "foreign"), "deny");
});

test("Pi instructions retain exact nested tool schema; summary denies MCP and native reads", linux, async t => {
  const { agent } = await fixture(t);
  const system = "You are a coding assistant running inside pi, a coding agent harness.\n\n<rules>\nFollow the project conventions.\n</rules>";
  const prompt = agent.instructions(system, [tool]);
  assert.match(prompt, /Use the active Pi MCP tools/);
  assert.match(prompt, /Follow the project conventions/);
  assert.doesNotMatch(prompt, /running inside pi|<identity>/);
  assert.deepEqual(JSON.parse(prompt.split("<pi_mcp_tools>\n")[1].split("\n</pi_mcp_tools>")[0]), [
    { ...tool, name: alias },
  ]);
  const summary = await fixture(t, true);
  const { permissions } = await json(summary.agent.settingsFile);
  assert.ok(permissions.deny.includes("read_file(*)"));
  assert.ok(permissions.deny.includes("mcp(*)"));
  assert.equal(permissions.allow, undefined);
  await summary.agent.bind("current", [tool]);
  assert.equal(summary.check("call_mcp_tool", { ServerName: DEFAULT_AGENT_SERVER, ToolName: alias }), "deny");
  assert.equal(summary.check("read_file", { Path: await put(join(summary.agent.archiveDirectory, "tool-output", `${randomUUID()}.txt`)) }), "deny");
  assert.match(summary.agent.instructions(system, [tool]), /Use no tools/);
  assert.doesNotMatch(summary.agent.instructions(system, [tool]), /<pi_mcp_tools>/);
});

test("Bubblewrap mounts only private runtime state and selected read-only inputs", linux, async t => {
  const { root, agent } = await fixture(t);
  const hostHome = join(root, "host-home");
  const tokenPath = join(".gemini", "antigravity-cli", "antigravity-oauth-token");
  const env = { IGNORED_ENV: "unrelated", HTTPS_PROXY: "https://proxy.example.invalid" };
  const argv = buildAcpArgv({ geminiDir: agent.geminiDir, defaultAgentSettings: agent.settingsFile });
  const launch = overrides => agent.sandboxArgv(process.execPath, argv, { ...env, ...overrides }, hostHome);
  assert.throws(() => launch(), /OAuth token is missing/);
  const token = await put(join(hostHome, tokenPath), "synthetic fixture");
  await chmod(token, 0o644);
  assert.throws(() => launch(), /owner-only OAuth/);
  await chmod(token, 0o600);
  const authenticatedProxy = new URL(env.HTTPS_PROXY);
  authenticatedProxy.username = "fixture";
  assert.throws(() => launch({ HTTPS_PROXY: authenticatedProxy.href }), /without credentials/);
  const args = launch();
  assert.ok(args.includes("--clearenv"));
  assert.ok(args.includes("--unshare-user"));
  assert.ok(args.includes("--unshare-pid"));
  assert.ok(!args.includes("IGNORED_ENV") && !args.includes(hostHome));
  assert.deepEqual(args.slice(args.indexOf(token) - 1, args.indexOf(token) + 2), [
    "--ro-bind", token, join(dirname(agent.geminiDir), tokenPath),
  ]);
  for (const path of [agent.cwd, agent.archiveDirectory, dirname(agent.settingsFile)]) {
    assert.deepEqual(args.slice(args.indexOf(path) - 1, args.indexOf(path) + 2), ["--ro-bind", path, path]);
  }
  assert.deepEqual(args.slice(-argv.length - 2), ["--", "/agy", ...argv]);
});

test("a writable or symlinked policy root prevents default mode from starting", linux, async t => {
  const { root, agent } = await fixture(t);
  const state = dirname(dirname(dirname(agent.settingsFile)));
  const privateRoot = join(state, "default-agent");
  await chmod(privateRoot, 0o777);
  await assert.rejects(agent.prepare(), /owner-only/);
  const unrelatedState = await mkdir(join(root, "unrelated"), { recursive: true });
  await symlink(privateRoot, join(unrelatedState, "default-agent"));
  await assert.rejects(new DefaultAgent(unrelatedState, false).prepare(), /canonical path/);
});
