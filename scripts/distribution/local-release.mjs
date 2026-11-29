import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { verifyReleaseArtifacts } from "./verify-release.mjs";

const DEFAULT_REPO = "TantaWowa/device-deck";
const DEFAULT_WORKFLOW = "mac-release.yml";
const DEFAULT_ARTIFACT = "device-deck-arm64";
const BASE_ENV_KEYS = ["HOME", "TMPDIR", "PATH", "LANG", "USER", "LOGNAME", "SHELL"];

function runChecked(file, args, options = {}) {
  try {
    return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
  } catch (error) {
    if (options.redactErrors) {
      throw new Error(`${path.basename(file)} failed (${args[0] || "command"}). Secret arguments have been withheld.`);
    }
    const detail = [error.stderr, error.stdout].filter(Boolean).join("\n").trim();
    throw new Error(`${path.basename(file)} ${args.join(" ")} failed${detail ? `:\n${detail.slice(-1500)}` : "."}`);
  }
}

export function parseEnvFile(text) {
  const values = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

export async function resolveNotaryEnv({
  env = process.env,
  notaryEnvFile = env.DEVICE_DECK_NOTARY_ENV || path.join(os.homedir(), ".config/hope-release/publisher.env"),
  readText = file => readFile(file, "utf8"),
} = {}) {
  let fileValues = {};
  if (notaryEnvFile) {
    try { fileValues = parseEnvFile(await readText(notaryEnvFile)); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const pick = (...names) => {
    for (const name of names) {
      if (env[name]) return env[name];
      if (fileValues[name]) return fileValues[name];
    }
    return "";
  };
  const keyId = pick("DEVICE_DECK_NOTARY_KEY_ID", "APPLE_API_KEY_ID", "HOPE_APPLE_KEY_ID");
  const issuer = pick("DEVICE_DECK_NOTARY_ISSUER", "APPLE_API_ISSUER_ID", "HOPE_APPLE_ISSUER_ID");
  const keyPath = pick("DEVICE_DECK_NOTARY_KEY_PATH", "APPLE_API_PRIVATE_KEY_FILE", "HOPE_APPLE_PRIVATE_KEY_FILE");
  if (keyId || issuer || keyPath) {
    if (!keyId || !issuer || !keyPath) {
      throw new Error("Incomplete notarization API credentials: set key ID, issuer, and private key path together.");
    }
    return {
      DEVICE_DECK_NOTARY_KEY_ID: keyId,
      DEVICE_DECK_NOTARY_ISSUER: issuer,
      DEVICE_DECK_NOTARY_KEY_PATH: keyPath,
    };
  }
  if (env.DEVICE_DECK_NOTARY_PROFILE) {
    return { DEVICE_DECK_NOTARY_PROFILE: env.DEVICE_DECK_NOTARY_PROFILE };
  }
  throw new Error(`Missing notarization credentials in environment or ${notaryEnvFile}.`);
}

export function discoverKeychainIdentities(output) {
  const identities = {};
  const found = [...String(output || "").matchAll(/"([^"\n]+)"/g)].map(match => match[1]);
  for (const kind of ["APPLICATION", "INSTALLER"]) {
    const label = kind === "APPLICATION" ? "Application" : "Installer";
    const matches = [...new Set(found.filter(name => name.startsWith(`Developer ID ${label}: `)))];
    if (matches.length !== 1) {
      throw new Error(`Expected exactly one valid Developer ID ${label} identity in the signing keychain (found ${matches.length}).`);
    }
    identities[`DEVICE_DECK_${kind}_IDENTITY`] = matches[0];
  }
  return identities;
}

const keychainPaths = output => [...String(output || "").matchAll(/"([^"\n]+)"/g)].map(match => match[1]);

export async function withLockedKeychain({
  signingDir = process.env.DEVICE_DECK_SIGNING_DIR || path.join(os.homedir(), ".config/device-deck-release/signing"),
  run = (file, args, options) => runChecked(file, args, options),
  readText = file => readFile(file, "utf8"),
}, fn) {
  const keychain = path.join(signingDir, "device-deck.keychain-db");
  const passwordFile = path.join(signingDir, "keychain-password");
  const password = (await readText(passwordFile)).replace(/\r?\n$/, "");
  if (!password) throw new Error("Signing keychain password file is empty.");
  const prior = keychainPaths(run("/usr/bin/security", ["list-keychains", "-d", "user"]));
  if (!prior.length) throw new Error("Cannot safely preserve the user's original keychain search list.");
  const restored = prior.filter(entry => entry !== keychain);
  if (!restored.length) throw new Error("Refusing to run with the signing keychain as the only user keychain.");
  run("/usr/bin/security", ["unlock-keychain", "-p", password, keychain], { redactErrors: true });
  try {
    const identities = discoverKeychainIdentities(run("/usr/bin/security", ["find-identity", "-v", keychain]));
    run("/usr/bin/security", ["list-keychains", "-d", "user", "-s", keychain, ...restored]);
    return await fn({ keychain, identities });
  } finally {
    let restoreError;
    try { run("/usr/bin/security", ["list-keychains", "-d", "user", "-s", ...restored]); }
    catch (error) { restoreError = error; }
    try { run("/usr/bin/security", ["lock-keychain", keychain]); }
    catch (error) { if (!restoreError) restoreError = error; }
    if (restoreError) throw restoreError;
  }
}

export async function sha256File(filePath) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) digest.update(chunk);
  return digest.digest("hex");
}

export function verifyCiArchiveReceipt({ workflow, artifact, archiveBytes, archiveSha256, commit, version }) {
  if (workflow?.conclusion !== "success" || workflow?.headSha !== commit) {
    throw new Error(`Workflow run ${workflow?.databaseId || "unknown"} is not a successful run for commit ${commit}.`);
  }
  if (!workflow.jobs?.some(job => job.name === "package" && job.conclusion === "success")) {
    throw new Error(`Workflow run ${workflow.databaseId} did not complete the package job successfully.`);
  }
  if (!artifact?.id || artifact.workflow_run?.id !== workflow.databaseId || artifact.workflow_run?.head_sha !== commit) {
    throw new Error("GitHub artifact metadata does not match the verified workflow run and commit.");
  }
  if (artifact.expired) throw new Error(`Artifact ${artifact.id} has expired.`);
  if (artifact.size_in_bytes !== archiveBytes) {
    throw new Error(`Downloaded artifact size (${archiveBytes}) does not match GitHub API metadata (${artifact.size_in_bytes}).`);
  }
  if (`sha256:${archiveSha256}` !== artifact.digest) {
    throw new Error(`Downloaded artifact SHA-256 (${archiveSha256}) does not match GitHub API digest (${artifact.digest}).`);
  }
  return `device-deck-${version}-macos-arm64`;
}

export function verifyReleaseAssetUploads({ release, expectedFiles, tag, commit, expectDraft, expectPrerelease }) {
  if (release?.tagName !== tag) throw new Error(`Release tag mismatch: expected ${tag}, got ${release?.tagName}.`);
  if (release?.targetCommitish !== commit) throw new Error(`Release target commit mismatch: expected ${commit}.`);
  if (Boolean(release?.isDraft) !== Boolean(expectDraft)) {
    throw new Error(`Release draft state mismatch: expected ${expectDraft}, got ${release?.isDraft}.`);
  }
  if (Boolean(release?.isPrerelease) !== Boolean(expectPrerelease)) {
    throw new Error(`Release prerelease state mismatch: expected ${expectPrerelease}, got ${release?.isPrerelease}.`);
  }
  const actualNames = (release.assets || []).map(asset => asset.name).sort();
  const expectedNames = Object.keys(expectedFiles).sort();
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
    throw new Error(`Uploaded release asset names do not match expected assets (${expectedNames.join(", ")}).`);
  }
  for (const asset of release.assets) {
    const expected = expectedFiles[asset.name];
    if (asset.state !== "uploaded") throw new Error(`Asset ${asset.name} is not in uploaded state (${asset.state}).`);
    if (asset.size !== expected.bytes) throw new Error(`Asset ${asset.name} size mismatch (${asset.size} vs ${expected.bytes}).`);
    if (asset.digest !== `sha256:${expected.sha256}`) {
      throw new Error(`Asset ${asset.name} SHA-256 digest mismatch (${asset.digest} vs sha256:${expected.sha256}).`);
    }
  }
}

function defaultReleaseNotes(version) {
  return [
    `Device Deck ${version} signed and Apple-notarized Apple silicon installer.`,
    "",
    "The signed package passed its staged lifecycle proof. Clean-Mac installation, reboot and cross-account acceptance remain unverified for this beta.",
    "",
  ].join("\n");
}

function findOrDispatchRun({ repo, commit, runId, dispatch, ref, run }) {
  if (runId) return Number(runId);
  const runs = JSON.parse(run("gh", [
    "run", "list", "--repo", repo, "--workflow", DEFAULT_WORKFLOW, "--limit", "20",
    "--json", "databaseId,headSha,status,conclusion,event",
  ]));
  const match = runs.find(item => item.headSha === commit && item.status === "completed" && item.conclusion === "success");
  if (match) return match.databaseId;
  if (!dispatch) {
    throw new Error(`No successful ${DEFAULT_WORKFLOW} run found for commit ${commit}. Re-run with --dispatch or pass --run ID.`);
  }
  run("gh", ["workflow", "run", DEFAULT_WORKFLOW, "--repo", repo, "--ref", ref, "-f", "publish=false"]);
  const deadline = Date.now() + 60_000;
  let dispatchedId = null;
  while (Date.now() < deadline && !dispatchedId) {
    const recent = JSON.parse(run("gh", [
      "run", "list", "--repo", repo, "--workflow", DEFAULT_WORKFLOW, "--branch", ref, "--limit", "5",
      "--json", "databaseId,headSha,status,event",
    ]));
    const active = recent.find(item => item.headSha === commit && item.event === "workflow_dispatch");
    if (active) dispatchedId = active.databaseId;
    else execFileSync("/bin/sleep", ["3"]);
  }
  if (!dispatchedId) throw new Error(`Timed out waiting for dispatched ${DEFAULT_WORKFLOW} run on ${ref}.`);
  execFileSync("gh", ["run", "watch", String(dispatchedId), "--repo", repo, "--exit-status"], { stdio: "inherit" });
  return dispatchedId;
}

export async function runLocalMacRelease(options) {
  const repoRoot = path.resolve(options.repoRoot || process.cwd());
  const repo = options.repo || DEFAULT_REPO;
  const run = (file, args, opts) => runChecked(file, args, { cwd: repoRoot, ...opts });

  const dirty = run("git", ["status", "--porcelain"]).trim();
  if (dirty) throw new Error("Refusing local release from a dirty checkout. Commit or stash changes first.");
  const headCommit = run("git", ["rev-parse", "HEAD"]).trim();
  const commit = options.commit || headCommit;
  if (commit !== headCommit) throw new Error(`Checkout HEAD (${headCommit}) does not match --commit (${commit}).`);

  const pkgJson = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
  const version = pkgJson.version;
  if (!/^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(version || "")) {
    throw new Error(`Invalid package.json version: ${version}`);
  }
  const stem = `device-deck-${version}-macos-arm64`;
  const tag = `v${version}`;
  const isPrerelease = version.includes("-");

  const workDir = path.resolve(
    options.workDir || path.join(os.homedir(), "hope-scratch", "device-deck", `release-${tag}-${commit.slice(0, 7)}`),
  );
  const inputDir = path.join(workDir, "input");
  const signedDir = path.join(workDir, "signed");
  const assetsDir = path.join(workDir, "release-assets");
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  await mkdir(inputDir, { recursive: true, mode: 0o700 });
  await mkdir(signedDir, { recursive: true, mode: 0o700 });
  await mkdir(assetsDir, { recursive: true, mode: 0o700 });

  const runId = findOrDispatchRun({
    repo,
    commit,
    runId: options.run,
    dispatch: Boolean(options.dispatch),
    ref: options.ref || "main",
    run,
  });

  const workflow = JSON.parse(run("gh", [
    "run", "view", String(runId), "--repo", repo, "--json", "databaseId,headSha,conclusion,jobs",
  ]));
  await writeFile(path.join(workDir, "workflow.json"), `${JSON.stringify(workflow, null, 2)}\n`, { mode: 0o600 });

  const artifactsList = JSON.parse(run("gh", ["api", `repos/${repo}/actions/runs/${runId}/artifacts`]));
  const artifact = (artifactsList.artifacts || []).find(item => item.name === DEFAULT_ARTIFACT && !item.expired);
  if (!artifact) throw new Error(`Artifact ${DEFAULT_ARTIFACT} not found on run ${runId}.`);
  await writeFile(path.join(workDir, "artifact.json"), `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 });

  const archivePath = path.join(workDir, "artifact.zip");
  const archiveBuffer = execFileSync("gh", ["api", `repos/${repo}/actions/artifacts/${artifact.id}/zip`], {
    cwd: repoRoot,
    maxBuffer: 512 * 1024 * 1024,
  });
  await writeFile(archivePath, archiveBuffer, { mode: 0o600 });
  const archiveSha256 = await sha256File(archivePath);
  verifyCiArchiveReceipt({
    workflow,
    artifact,
    archiveBytes: (await stat(archivePath)).size,
    archiveSha256,
    commit,
    version,
  });

  for (const existing of await readdir(inputDir)) {
    const target = path.join(inputDir, existing);
    await chmod(target, 0o600);
    await unlink(target);
  }
  run("/usr/bin/unzip", ["-oq", archivePath, "-d", inputDir]);
  const extracted = (await readdir(inputDir)).sort();
  const expectedInput = [`${stem}.json`, `${stem}.pkg`, `${stem}.pkg.sha256`].sort();
  if (JSON.stringify(extracted) !== JSON.stringify(expectedInput)) {
    throw new Error(`Unexpected CI archive contents: ${extracted.join(", ")}`);
  }
  for (const name of extracted) await chmod(path.join(inputDir, name), 0o400);

  const sourceMeta = JSON.parse(await readFile(path.join(inputDir, `${stem}.json`), "utf8"));
  const sourcePkg = path.join(inputDir, `${stem}.pkg`);
  const sourcePkgSha = await sha256File(sourcePkg);
  if (
    sourceMeta.arch !== "arm64"
    || sourceMeta.version !== version
    || sourceMeta.build?.commit !== commit
    || sourceMeta.signing !== "ad-hoc"
    || sourceMeta.bytes !== (await stat(sourcePkg)).size
    || sourceMeta.sha256 !== sourcePkgSha
  ) {
    throw new Error("Unsigned CI package metadata failed integrity verification.");
  }
  if ((await readFile(path.join(inputDir, `${stem}.pkg.sha256`), "utf8")).trim() !== `${sourcePkgSha}  ${stem}.pkg`) {
    throw new Error("Unsigned CI package checksum sidecar does not match installer.");
  }

  const notaryEnv = await resolveNotaryEnv({ notaryEnvFile: options.notaryEnv });
  await withLockedKeychain({ signingDir: options.signingDir }, async ({ identities }) => {
    const cleanEnv = Object.fromEntries(BASE_ENV_KEYS.filter(key => process.env[key]).map(key => [key, process.env[key]]));
    const signEnv = { ...cleanEnv, ...identities, ...notaryEnv };
    execFileSync("npm", [
      "run", "package:mac", "--", "--release",
      "--from-package", sourcePkg,
      "--expected-commit", commit,
      "--output", signedDir,
    ], { cwd: repoRoot, env: signEnv, stdio: "inherit" });
  });

  const signedPkg = path.join(signedDir, `${stem}.pkg`);
  const stagedApp = path.join(signedDir, "staging", "arm64", "payload", "Applications", "Device Deck.app");
  execFileSync("npm", ["run", "proof:mac", "--", "--app", stagedApp, "--package", signedPkg], {
    cwd: repoRoot,
    stdio: "inherit",
  });

  for (const filename of [`${stem}.pkg`, `${stem}.pkg.sha256`, `${stem}.json`]) {
    await copyFile(path.join(signedDir, filename), path.join(assetsDir, filename));
  }
  await verifyReleaseArtifacts({ directory: assetsDir, version, commit });

  const signedMeta = JSON.parse(await readFile(path.join(assetsDir, `${stem}.json`), "utf8"));
  const expectedSource = {
    file: sourceMeta.file,
    bytes: sourceMeta.bytes,
    sha256: sourceMeta.sha256,
    commit: sourceMeta.build.commit,
  };
  if (JSON.stringify(signedMeta.sourcePackage) !== JSON.stringify(expectedSource)) {
    throw new Error("Signed release metadata sourcePackage does not match the verified CI input package.");
  }
  const pkgSig = run("/usr/sbin/pkgutil", ["--check-signature", signedPkg]);
  await writeFile(path.join(workDir, "installer-signature.log"), pkgSig, { mode: 0o600 });
  if (!pkgSig.includes("trusted by the Apple notary service")) {
    throw new Error("Signed installer failed pkgutil notarization verification.");
  }

  const result = {
    version,
    tag,
    commit,
    runId,
    artifactId: artifact.id,
    workDir,
    signedPkg,
    signedSha256: signedMeta.sha256,
    releaseUrl: null,
  };

  if (!options.publish && !options.draft) return result;

  const notesPath = options.notesFile
    ? path.resolve(options.notesFile)
    : path.join(workDir, "release-notes.md");
  if (!options.notesFile || !existsSync(notesPath)) {
    await writeFile(notesPath, defaultReleaseNotes(version), { mode: 0o600 });
  }

  const expectedFiles = {};
  for (const filename of [`${stem}.pkg`, `${stem}.pkg.sha256`, `${stem}.json`]) {
    const filePath = path.join(assetsDir, filename);
    expectedFiles[filename] = {
      bytes: (await stat(filePath)).size,
      sha256: await sha256File(filePath),
    };
  }

  const createArgs = [
    "release", "create", tag,
    path.join(assetsDir, `${stem}.pkg`),
    path.join(assetsDir, `${stem}.pkg.sha256`),
    path.join(assetsDir, `${stem}.json`),
    "--repo", repo,
    "--draft",
    "--target", commit,
    "--title", `Device Deck ${version}`,
    "--notes-file", notesPath,
    ...(isPrerelease ? ["--prerelease"] : []),
  ];
  run("gh", createArgs);

  const inspectRelease = () => JSON.parse(run("gh", [
    "release", "view", tag, "--repo", repo,
    "--json", "tagName,isDraft,isPrerelease,targetCommitish,url,assets",
  ]));

  const draftRelease = inspectRelease();
  verifyReleaseAssetUploads({
    release: draftRelease,
    expectedFiles,
    tag,
    commit,
    expectDraft: true,
    expectPrerelease: isPrerelease,
  });
  await writeFile(path.join(workDir, "draft-release.json"), `${JSON.stringify(draftRelease, null, 2)}\n`, { mode: 0o600 });

  if (options.publish) {
    run("gh", ["release", "edit", tag, "--repo", repo, "--draft=false"]);
    const published = inspectRelease();
    verifyReleaseAssetUploads({
      release: published,
      expectedFiles,
      tag,
      commit,
      expectDraft: false,
      expectPrerelease: isPrerelease,
    });
    await writeFile(path.join(workDir, "published-release.json"), `${JSON.stringify(published, null, 2)}\n`, { mode: 0o600 });
    result.releaseUrl = published.url;
  } else {
    result.releaseUrl = draftRelease.url;
  }

  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      repo: { type: "string" },
      commit: { type: "string" },
      run: { type: "string" },
      ref: { type: "string" },
      dispatch: { type: "boolean", default: false },
      "signing-dir": { type: "string" },
      "notary-env": { type: "string" },
      "work-dir": { type: "string" },
      "notes-file": { type: "string" },
      draft: { type: "boolean", default: false },
      publish: { type: "boolean", default: false },
    },
  });
  const summary = await runLocalMacRelease({
    repo: values.repo,
    commit: values.commit,
    run: values.run,
    ref: values.ref,
    dispatch: values.dispatch,
    signingDir: values["signing-dir"],
    notaryEnv: values["notary-env"],
    workDir: values["work-dir"],
    notesFile: values["notes-file"],
    draft: values.draft,
    publish: values.publish,
  });
  console.log(JSON.stringify(summary, null, 2));
}
