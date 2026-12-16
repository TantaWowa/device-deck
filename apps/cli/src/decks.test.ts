import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { deckFixture, pairedDecks, fixtureImage } from "../../../tests/decks";
import { downloadCapture } from "./decks";

const exec = promisify(execFile);

test("CLI selects a remote Deck through its local endpoint and releases the host lease", async (t) => {
  const f = await pairedDecks(); t.after(f.close);
  const env = { ...process.env, DEVICE_DECK_HOME: f.local.directory, DEVICE_DECK_TARGET: "local" };
  const cli = async (...args: string[]) => JSON.parse((await exec(process.execPath, ["--import", "tsx", "apps/cli/src/index.ts", ...args, "--json"], { env })).stdout);
  assert.equal((await cli("devices", "--deck", "ms"))[0].name, "Host TV");
  assert.equal((await cli("devices"))[0].name, "Local TV");
  const session = await cli("reserve", "--deck", "ms", "--device", "tv", "--owner", "CLI test", "--reason", "Remote reservation");
  assert.equal(f.local.deck.store.sessions().length, 0);
  assert.equal(f.host.deck.store.sessions()[0].owner, "CLI test");
  const shot = await cli("screenshot", "--deck", "ms", "--session", session.session.id, "--lease", session.leaseToken, "--mode", "clean");
  const captureFile = path.join(f.local.directory, "remote.png");
  await cli("download", shot.id, "--deck", "ms", "--output", captureFile);
  assert.deepEqual(await readFile(captureFile), fixtureImage);
  await assert.rejects(cli("download", shot.id, "--deck", "ms", "--output", captureFile), /exist/i);
  await cli("release", "--deck", "ms", "--session", session.session.id, "--lease", session.leaseToken);
  assert.equal(f.host.deck.store.session(session.session.id).state, "closed");
  const link = await cli("ui", "--deck", "ms");
  assert.equal(new URL(link.url).origin, f.local.address);
  assert.equal(new URL(link.url).searchParams.get("deck"), "ms");
  await assert.rejects(cli("stop", "--deck", "ms"), /manages the local Mac/);
  const output = path.join(f.local.directory, "access.json");
  const grant = await cli("decks", "grant", "other", "--output", output);
  assert.equal(grant.token, undefined);
  assert.ok(JSON.parse(await readFile(output, "utf8")).token);
});

test("MCP discovers remote Decks and returns a remote screenshot inline without reserving locally", async (t) => {
  const f = await pairedDecks(); t.after(f.close);
  const client = new Client({ name: "deck-sharing-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", "packages/mcp/src/index.ts"],
    env: { PATH: process.env.PATH || "", DEVICE_DECK_HOME: f.local.directory }, stderr: "pipe",
  });
  await client.connect(transport); t.after(() => client.close());
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    assert.ok(Array.isArray(result.content));
    const first = result.content[0];
    assert.equal(first.type, "text");
    return { data: JSON.parse(first.text), content: result.content };
  };
  assert.equal((await invoke("decks_list", {})).data.decks[0].name, "ms");
  assert.equal((await invoke("inventory", { deck: "ms" })).data.devices[0].name, "Host TV");
  const { data } = await invoke("sessions_reserve", { deck: "ms", selector: { device: "tv" }, owner: "MCP test", reason: "Remote screenshot" });
  const lease = { deck: "ms", sessionId: data.session.id, leaseToken: data.leaseToken };
  const shot = await invoke("captures_screenshot", { ...lease, mode: "clean", clipboard: false });
  assert.equal(shot.data.status, "completed");
  assert.equal(shot.content[1].type, "image");
  assert.equal(f.local.deck.store.sessions().length, 0);
  await invoke("sessions_release", lease);
  assert.equal(f.host.deck.store.session(data.session.id).state, "closed");
});

test("CLI accepts a dash-prefixed lease token and rejects a missing lease value", async (t) => {
  const f = await deckFixture("Local"); t.after(f.close);
  const env = { ...process.env, DEVICE_DECK_HOME: f.directory, DEVICE_DECK_TARGET: "local" };
  const leaseToken = "-" + "A".repeat(42);
  await f.deck.execute("sessions.reserveGroup", {
    version: 1, groupId: "cli/dash", leaseToken, owner: "CLI test", reason: "Check lease parsing",
    requests: { television: { selector: { device: "tv" } } },
  });
  const [session] = f.deck.store.sessions();
  const screenshot = (...args: string[]) => exec(process.execPath, [
    "--import", "tsx", "apps/cli/src/index.ts", "screenshot", "--session", session.id, "--lease", ...args, "--json",
  ], { env });
  await assert.rejects(screenshot(), (error: { code?: number }) => error.code === 2);
  assert.equal(JSON.parse((await screenshot(leaseToken)).stdout).status, "completed");
});

test("CLI download preserves default EEXIST and supports opt-in --overwrite safely", async (t) => {
  const f = await pairedDecks(); t.after(f.close);
  const outDir = await mkdtemp(path.join(os.tmpdir(), "deck-download-cli-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const env = { ...process.env, DEVICE_DECK_HOME: f.local.directory, DEVICE_DECK_TARGET: "local" };
  const cli = async (...args: string[]) =>
    JSON.parse((await exec(process.execPath, ["--import", "tsx", "apps/cli/src/index.ts", ...args, "--json"], { env })).stdout);

  const session = await cli("reserve", "--deck", "ms", "--device", "tv", "--owner", "CLI overwrite test", "--reason", "Download overwrite");
  const shot = await cli("screenshot", "--deck", "ms", "--session", session.session.id, "--lease", session.leaseToken, "--mode", "clean");

  const captureFile = path.join(outDir, "capture.png");
  const original = Buffer.from("previous-capture-bytes");
  await writeFile(captureFile, original);

  await assert.rejects(
    cli("download", shot.id, "--deck", "ms", "--output", captureFile),
    (error: { stderr?: string }) => /EEXIST/.test(error.stderr || ""),
  );
  assert.deepEqual(await readFile(captureFile), original);

  const replaced = await cli("download", shot.id, "--deck", "ms", "--output", captureFile, "--overwrite");
  assert.equal(replaced.file, captureFile);
  assert.equal(replaced.bytes, fixtureImage.length);
  assert.deepEqual(await readFile(captureFile), fixtureImage);
  assert.equal((await stat(captureFile)).mode & 0o777, 0o600);

  const freshFile = path.join(outDir, "fresh.png");
  const fresh = await cli("download", shot.id, "--deck", "ms", "--output", freshFile, "--overwrite");
  assert.equal(fresh.bytes, fixtureImage.length);
  assert.deepEqual(await readFile(freshFile), fixtureImage);

  const linkTarget = path.join(outDir, "target.png");
  const linkPath = path.join(outDir, "link.png");
  await writeFile(linkTarget, original);
  await symlink(linkTarget, linkPath);
  await assert.rejects(
    cli("download", shot.id, "--deck", "ms", "--output", linkPath, "--overwrite"),
    (error: { stderr?: string; code?: number }) => error.code === 2 && /symlink/i.test(error.stderr || ""),
  );
  assert.equal((await lstat(linkPath)).isSymbolicLink(), true);
  assert.deepEqual(await readFile(linkTarget), original);

  const danglingLink = path.join(outDir, "dangling.png");
  await symlink(path.join(outDir, "does-not-exist.png"), danglingLink);
  await assert.rejects(
    cli("download", shot.id, "--deck", "ms", "--output", danglingLink, "--overwrite"),
    (error: { stderr?: string; code?: number }) => error.code === 2 && /symlink/i.test(error.stderr || ""),
  );
  assert.equal((await lstat(danglingLink)).isSymbolicLink(), true);

  const dirPath = path.join(outDir, "existing-dir");
  await mkdir(dirPath);
  await assert.rejects(
    cli("download", shot.id, "--deck", "ms", "--output", dirPath, "--overwrite"),
    (error: { stderr?: string; code?: number }) => error.code === 2 && /directory/i.test(error.stderr || ""),
  );
  assert.equal((await lstat(dirPath)).isDirectory(), true);

  await assert.rejects(
    cli("download", "missing-capture-id", "--deck", "ms", "--output", captureFile, "--overwrite"),
  );
  assert.deepEqual(await readFile(captureFile), fixtureImage);
  assert.deepEqual((await readdir(outDir)).sort(), ["capture.png", "dangling.png", "existing-dir", "fresh.png", "link.png", "target.png"]);
  await cli("release", "--deck", "ms", "--session", session.session.id, "--lease", session.leaseToken);
});

test("downloadCapture handles multi-chunk overwrite, stream failure cleanup, and pre-rename symlink checks", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "deck-download-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, "shot.png");
  const existing = Buffer.from("keep-me-intact");
  await writeFile(file, existing);

  await assert.rejects(
    downloadCapture("cap-1", file, {
      request: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    }),
    (error: NodeJS.ErrnoException) => error.code === "EEXIST",
  );
  assert.deepEqual(await readFile(file), existing);

  let sentPartial = false;
  let sawTempDuringStream = false;
  const failedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentPartial) {
        sentPartial = true;
        controller.enqueue(Buffer.from("partial-data"));
        return;
      }
      sawTempDuringStream = (await readdir(dir)).some((name) => name.startsWith(".devdeck-download-"));
      controller.error(new Error("simulated stream drop"));
    },
  });
  await assert.rejects(
    downloadCapture("cap-1", file, {
      overwrite: true,
      request: async () => new Response(failedStream, { status: 200 }),
    }),
    /simulated stream drop/,
  );
  assert.equal(sawTempDuringStream, true);
  assert.deepEqual(await readFile(file), existing);
  assert.deepEqual(await readdir(dir), ["shot.png"]);

  await assert.rejects(
    downloadCapture("cap-1", file, {
      overwrite: true,
      request: async () => new Response(JSON.stringify({ error: "not-found", message: "Capture missing" }), { status: 404 }),
    }),
    /Capture missing/,
  );
  assert.deepEqual(await readFile(file), existing);
  assert.deepEqual(await readdir(dir), ["shot.png"]);

  let requestCount = 0;
  const symlinkPath = path.join(dir, "shortcut.png");
  await symlink(file, symlinkPath);
  await assert.rejects(
    downloadCapture("cap-1", symlinkPath, {
      overwrite: true,
      request: async () => { requestCount++; return new Response(new Uint8Array([9]), { status: 200 }); },
    }),
    /Refusing to overwrite symlink/,
  );
  assert.equal(requestCount, 0);

  const multiChunk = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from("hello-"));
      controller.enqueue(Buffer.from("world"));
      controller.close();
    },
  });
  const ok = await downloadCapture("cap-1", file, {
    overwrite: true,
    request: async () => new Response(multiChunk, { status: 200 }),
  });
  assert.deepEqual(ok, { file, bytes: 11 });
  assert.equal(await readFile(file, "utf8"), "hello-world");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(dir)).sort(), ["shortcut.png", "shot.png"]);

  const raceTarget = path.join(dir, "race-target.png");
  const raceFile = path.join(dir, "race.png");
  await writeFile(raceTarget, "untouched-target");
  await writeFile(raceFile, "before-swap");
  const swappingStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      controller.enqueue(Buffer.from("new-content"));
      await unlink(raceFile);
      await symlink(raceTarget, raceFile);
      controller.close();
    },
  });
  await assert.rejects(
    downloadCapture("cap-1", raceFile, {
      overwrite: true,
      request: async () => new Response(swappingStream, { status: 200 }),
    }),
    /Refusing to overwrite symlink/,
  );
  assert.equal((await lstat(raceFile)).isSymbolicLink(), true);
  assert.equal(await readFile(raceTarget, "utf8"), "untouched-target");
  assert.deepEqual((await readdir(dir)).sort(), ["race-target.png", "race.png", "shortcut.png", "shot.png"]);
});
