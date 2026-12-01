import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// Source builds on a clean Mac can use an isolated compiler. The installed
// application ships only the resulting binary and its dependency notices.
async function cargoEnvironment() {
  const env = { ...process.env, MACOSX_DEPLOYMENT_TARGET: "14.0" };
  if (spawnSync("cargo", ["--version"], { env }).status === 0) return env;
  const cache = path.resolve("work/apple-usb-build-tools");
  const toolchain = "1.100.1";
  env.CARGO_HOME = path.join(cache, "cargo");
  env.RUSTUP_HOME = path.join(cache, "rustup");
  env.RUSTUP_TOOLCHAIN = toolchain;
  env.PATH = path.join(env.CARGO_HOME, "bin") + path.delimiter + env.PATH;
  if (spawnSync("cargo", ["--version"], { env }).status === 0) return env;
  await mkdir(cache, { recursive: true });
  const temp = await mkdtemp(path.join(cache, "bootstrap-"));
  try {
    const init = path.join(temp, "rustup-init");
    const url = "https://static.rust-lang.org/rustup/archive/1.29.3/aarch64-apple-darwin/rustup-init";
    execFileSync("/usr/bin/curl", ["--fail", "--location", "--retry", "3", "--silent", "--show-error", "--output", init, url]);
    const digest = createHash("sha256").update(await readFile(init)).digest("hex");
    if (digest !== "63752a1919a3a4793173ec70f8f212621a7ce38ba6a246095984482f4de20f9f") throw new Error("Rust bootstrap checksum mismatch.");
    await chmod(init, 0o700);
    execFileSync(init, ["-y", "--no-modify-path", "--profile", "minimal", "--default-toolchain", toolchain],
      { env, stdio: "inherit" });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return env;
}

export async function buildAppleUsbAwake() {
  const manifest = "native/apple-usb-awake/Cargo.toml";
  const target = "aarch64-apple-darwin";
  const env = await cargoEnvironment();
  execFileSync("cargo", ["build", "--manifest-path", manifest, "--locked", "--release", "--target", target,
    "--target-dir", "build/usb-rust"], { env, stdio: "inherit" });
  const binary = "build/native/deck-apple-usb-awake";
  await copyFile(path.join("build/usb-rust", target, "release/deck-apple-usb-awake"), binary);
  await chmod(binary, 0o755);

  const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked",
    "--manifest-path", manifest, "--filter-platform", target], { env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
  const notices = [];
  for (const pkg of metadata.packages.filter(pkg => pkg.source)) {
    const dir = path.dirname(pkg.manifest_path);
    const files = (await readdir(dir, { withFileTypes: true }))
      .filter(file => file.isFile() && /^(licen[sc]e|copying|notice|copyright)([.-]|$)/i.test(file.name))
      .map(file => file.name);
    if (pkg.license_file && !files.includes(pkg.license_file)) files.push(pkg.license_file);
    const texts = await Promise.all(files.sort().map(file => readFile(path.join(dir, file), "utf8")));
    notices.push([pkg.name + " " + pkg.version, pkg.license, pkg.repository, ...texts].filter(Boolean).join("\n"));
  }
  await writeFile("build/native/apple-usb-awake-NOTICES.txt", notices.join("\n\n") + "\n");
}
