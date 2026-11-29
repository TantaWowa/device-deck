import assert from "node:assert/strict";
import test from "node:test";
import {
  discoverKeychainIdentities,
  parseEnvFile,
  resolveNotaryEnv,
  verifyCiArchiveReceipt,
  verifyReleaseAssetUploads,
  withLockedKeychain,
} from "./local-release.mjs";

test("parseEnvFile extracts exported and plain key-value pairs without executing code", () => {
  const parsed = parseEnvFile(`
    # comment
    export HOPE_APPLE_KEY_ID="KEY123"
    HOPE_APPLE_ISSUER_ID='ISSUER-456'
    HOPE_APPLE_PRIVATE_KEY_FILE=/Users/dev/AuthKey.p8
  `);
  assert.deepEqual(parsed, {
    HOPE_APPLE_KEY_ID: "KEY123",
    HOPE_APPLE_ISSUER_ID: "ISSUER-456",
    HOPE_APPLE_PRIVATE_KEY_FILE: "/Users/dev/AuthKey.p8",
  });
});

test("resolveNotaryEnv maps publisher.env fallback and rejects partial API credentials", async () => {
  const resolved = await resolveNotaryEnv({
    env: {},
    notaryEnvFile: "/fake/publisher.env",
    readText: async () => [
      'export HOPE_APPLE_KEY_ID="ABC"',
      'export HOPE_APPLE_ISSUER_ID="DEF"',
      'export HOPE_APPLE_PRIVATE_KEY_FILE="/keys/AuthKey.p8"',
    ].join("\n"),
  });
  assert.deepEqual(resolved, {
    DEVICE_DECK_NOTARY_KEY_ID: "ABC",
    DEVICE_DECK_NOTARY_ISSUER: "DEF",
    DEVICE_DECK_NOTARY_KEY_PATH: "/keys/AuthKey.p8",
  });

  await assert.rejects(
    resolveNotaryEnv({
      env: { DEVICE_DECK_NOTARY_KEY_ID: "ONLY_ONE" },
      notaryEnvFile: "/missing",
      readText: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    }),
    /Incomplete notarization API credentials/,
  );
});

test("discoverKeychainIdentities requires one Application and one Installer Developer ID", () => {
  const output = `
    1) AAAA "Developer ID Application: Example Corp (TEAM123456)"
    2) BBBB "Developer ID Installer: Example Corp (TEAM123456)"
       2 valid identities found
  `;
  assert.deepEqual(discoverKeychainIdentities(output), {
    DEVICE_DECK_APPLICATION_IDENTITY: "Developer ID Application: Example Corp (TEAM123456)",
    DEVICE_DECK_INSTALLER_IDENTITY: "Developer ID Installer: Example Corp (TEAM123456)",
  });
  assert.throws(() => discoverKeychainIdentities('1) AAAA "Developer ID Application: Example Corp (TEAM123456)"'), /Installer/);
});

test("withLockedKeychain unlocks, runs, restores prior keychains, and relocks even on failure", async () => {
  const calls = [];
  const run = (file, args) => {
    calls.push([file, args[0], ...args.slice(1).map(v => (v === "super-secret" ? "<redacted>" : v))]);
    if (args[0] === "list-keychains" && !args.includes("-s")) {
      return '    "/Users/dev/Library/Keychains/login.keychain-db"\n';
    }
    if (args[0] === "find-identity") {
      return [
        '1) AAAA "Developer ID Application: Example Corp (TEAM123456)"',
        '2) BBBB "Developer ID Installer: Example Corp (TEAM123456)"',
      ].join("\n");
    }
    return "";
  };

  await assert.rejects(
    withLockedKeychain(
      { signingDir: "/private/signing", run, readText: async () => "super-secret\n" },
      async ({ identities }) => {
        assert.equal(identities.DEVICE_DECK_APPLICATION_IDENTITY, "Developer ID Application: Example Corp (TEAM123456)");
        throw new Error("boom during signing");
      },
    ),
    /boom during signing/,
  );

  assert.deepEqual(calls, [
    ["/usr/bin/security", "list-keychains", "-d", "user"],
    ["/usr/bin/security", "unlock-keychain", "-p", "<redacted>", "/private/signing/device-deck.keychain-db"],
    ["/usr/bin/security", "find-identity", "-v", "/private/signing/device-deck.keychain-db"],
    ["/usr/bin/security", "list-keychains", "-d", "user", "-s", "/private/signing/device-deck.keychain-db", "/Users/dev/Library/Keychains/login.keychain-db"],
    ["/usr/bin/security", "list-keychains", "-d", "user", "-s", "/Users/dev/Library/Keychains/login.keychain-db"],
    ["/usr/bin/security", "lock-keychain", "/private/signing/device-deck.keychain-db"],
  ]);
});

test("verifyCiArchiveReceipt and verifyReleaseAssetUploads enforce exact commit and SHA-256 digests", () => {
  const commit = "a".repeat(40);
  const workflow = { databaseId: 42, headSha: commit, conclusion: "success", jobs: [{ name: "package", conclusion: "success" }] };
  const artifact = {
    id: 99,
    expired: false,
    size_in_bytes: 1234,
    digest: "sha256:deadbeef",
    workflow_run: { id: 42, head_sha: commit },
  };
  assert.equal(
    verifyCiArchiveReceipt({ workflow, artifact, archiveBytes: 1234, archiveSha256: "deadbeef", commit, version: "0.9.0-beta.10" }),
    "device-deck-0.9.0-beta.10-macos-arm64",
  );
  assert.throws(
    () => verifyCiArchiveReceipt({ workflow, artifact, archiveBytes: 1234, archiveSha256: "wrong", commit, version: "0.9.0-beta.10" }),
    /SHA-256/,
  );

  const expectedFiles = {
    "a.pkg": { bytes: 100, sha256: "111" },
    "a.pkg.sha256": { bytes: 10, sha256: "222" },
    "a.json": { bytes: 20, sha256: "333" },
  };
  const release = {
    tagName: "v0.9.0-beta.10",
    targetCommitish: commit,
    isDraft: false,
    isPrerelease: true,
    assets: [
      { name: "a.pkg", state: "uploaded", size: 100, digest: "sha256:111" },
      { name: "a.pkg.sha256", state: "uploaded", size: 10, digest: "sha256:222" },
      { name: "a.json", state: "uploaded", size: 20, digest: "sha256:333" },
    ],
  };
  verifyReleaseAssetUploads({ release, expectedFiles, tag: "v0.9.0-beta.10", commit, expectDraft: false, expectPrerelease: true });
  assert.throws(
    () => verifyReleaseAssetUploads({
      release: { ...release, assets: [{ ...release.assets[0], digest: "sha256:bad" }, ...release.assets.slice(1)] },
      expectedFiles,
      tag: "v0.9.0-beta.10",
      commit,
      expectDraft: false,
      expectPrerelease: true,
    }),
    /SHA-256 digest mismatch/,
  );
});
