import { SerialQueue } from "../../config/src";
import { androidUserApps, uninstallAndroidApp } from "./installed-apps";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import { run, available } from "./process";
import { androidBootReady, androidDisplayReady } from "./android-state";
import { freezeAdbTransport } from "./scrcpy";
import {
  DeckError,
  fail,
  type Config,
  type DeviceConfig,
  type SimulatorLaunchOwnership,
} from "../../core/src/local/types";
const emulatorSerial = /^emulator-\d+$/;
const avdName = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const launchMarker = /^[a-f0-9]{32}$/;
const launchProperty = "qemu.devdeck_launch";
const lowRamMiB = 1536;
const networkSettleRetries = 6;
type Runner = typeof run;

function guestInterfaces(output: string) {
  const interfaces: { name: string; flags: string[]; ipv4: string[]; up: boolean }[] = [];
  for (const line of output.split(/\r?\n/)) {
    const header = /^\d+: ([^:]+):\s+<([^>]*)>/.exec(line);
    if (header) {
      const flags = header[2].split(",");
      interfaces.push({
        name: header[1], flags, ipv4: [],
        up: flags.includes("UP") && !flags.includes("NO-CARRIER") && !/\bstate (?:DOWN|LOWERLAYERDOWN)\b/.test(line),
      });
    } else {
      const address = /^\s+inet\s+([\d.]+)(?:\/\d+)?(?:\s|$)/.exec(line)?.[1];
      if (address && isIPv4(address)) interfaces.at(-1)?.ipv4.push(address);
    }
  }
  return interfaces;
}
export const isAndroidEmulator = (d: DeviceConfig) =>
  d.kind === "virtual" &&
  d.connection.type === "adb" &&
  Boolean(d.connection.avdName || emulatorSerial.test(d.connection.serial));
export const usesAndroidLowRamProfile = (d: DeviceConfig) =>
  isAndroidEmulator(d) && Boolean(d.tags?.includes("android-low-ram"));
export const emulatorLaunchEnv = (
  port: number,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => ({
  ...env,
  ANDROID_ADB_SERVER_PORT: String(port),
  QEMU_AUDIO_DRV: env.QEMU_AUDIO_DRV || "none",
});
export class AndroidEmulators {
  private cleanupQueues = new Map<number, SerialQueue>();
  private readyBoots = new Map<string, string>();
  constructor(
    private config: () => Config,
    private execute: Runner = run,
    private has = available,
    private launch = (binary: string, args: string[], port: number) => {
      const child = spawn(binary, args, {
        detached: true,
        stdio: "ignore",
        env: emulatorLaunchEnv(port),
      });
      let error: string | undefined;
      child.once("error", (e) => (error = e.message));
      child.once(
        "exit",
        (code) => (error = `Emulator process exited (${code}).`),
      );
      child.unref();
      return () => error;
    },
    private sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    private signal = (pid: number, signal: NodeJS.Signals) =>
      process.kill(pid, signal),
  ) {}
  adb() {
    return this.config().tools.adb || "adb";
  }
  /** Called only while preparing a new lease, once the running AVD has been resolved. */
  async recoverLeaseNetwork(device: DeviceConfig) {
    if (!isAndroidEmulator(device) || device.connection.type !== "adb" || !device.connection.avdName)
      fail("emulator-identity-required", "Network recovery requires a resolved Android emulator.", 409);
    const bounded: Runner = (binary, args) => this.execute(binary, args, 2000);
    const adb = this.adb();
    const { args, port, serial } = await freezeAdbTransport(device, adb, bounded);
    const controls = [
      ["cmd", "connectivity", "airplane-mode", "disable"],
      ["svc", "wifi", "enable"],
      ...(device.inputMode === "remote" ? [] : [["svc", "data", "enable"]]),
      ["cmd", "connectivity", "set-chain3-enabled", "false"],
    ];
    const radioErrors: string[] = [];
    for (const command of controls) {
      // Older images print unsupported-command errors to stdout even on a failing exit.
      try {
        const result = await bounded(adb, [...args, "shell", ...command, "1>&2"]);
        if (/\b(?:error|exception|failed)\b/i.test(result.stderr)) throw new Error(result.stderr.trim());
      } catch (error) {
        const message = (error as Error).message;
        if (!/unknown (?:sub)?command|unsupported command|not (?:found|supported)|can't find service|no such service/i.test(message))
          radioErrors.push(`${command.join(" ")}: ${message}`);
      }
    }
    for (let attempt = 0; ; attempt++) {
      const result = await bounded(adb, [...args, "shell", "ip", "-4", "addr", "show"]);
      const interfaces = guestInterfaces(result.stdout.toString());
      const live = interfaces.some(nic => nic.up && nic.name !== "lo" && !nic.flags.includes("LOOPBACK") &&
        nic.ipv4.some(ip => !ip.startsWith("127.") && ip !== "0.0.0.0"));
      if (live) {
        if (radioErrors.length)
          fail("emulator-radio-recovery-failed", `Could not restore network controls for ${device.name}: ${radioErrors.join(", ")}`, 502);
        return;
      }
      // An unreadable listing is not evidence for killing the guest.
      if (!interfaces.some(nic => nic.name === "lo" && nic.flags.includes("LOOPBACK") && nic.ipv4.length))
        fail("emulator-network-unverified", `Could not read the guest IPv4 interfaces for ${device.name}.`, 502);
      if (attempt === networkSettleRetries) return {
        diagnostics: { avdName: device.connection.avdName, port, serial, interfaces, ...(radioErrors.length && { radioErrors }) },
        // A replacement reusing this console port must never receive the kill.
        stop: () => this.stopTransport(port, serial, args),
      };
      await this.sleep(1000);
    }
  }
  async verifyMemoryProfile(resolved: DeviceConfig, execute = this.execute) {
    if (!usesAndroidLowRamProfile(resolved)) return;
    const { args } = await freezeAdbTransport(resolved, this.adb(), execute);
    const result = await execute(this.adb(), [...args, "shell", "cat", "/proc/meminfo"], 3000)
      .catch(() => undefined);
    const match = result && !result.stderr.trim() &&
      /^MemTotal:[ \t]+(\d+)[ \t]+kB[ \t]*\r?$/m.exec(result.stdout.toString());
    const totalKiB = match ? Number(match[1]) : 0;
    if (!Number.isSafeInteger(totalKiB) || totalKiB <= 0)
      fail("emulator-memory-unverified",
        `Could not read guest RAM for ${resolved.name}. Check its ADB connection and retry.`, 409);
    // Linux MemTotal is usable guest RAM in KiB, excluding kernel-reserved pages.
    if (totalKiB > lowRamMiB * 1024)
      fail("emulator-memory-profile-mismatch",
        `${resolved.name} reports ${Math.ceil(totalKiB / 1024)} MiB of guest RAM. The android-low-ram budget is ${lowRamMiB} MiB. When current work finishes, close the AVD and launch it through Device Deck.`, 409);
  }
  async binary() {
    const configured = this.config().tools.emulator;
    if (configured) {
      if (await this.has(configured)) return configured;
      fail(
        "emulator-missing",
        "Configured Android emulator executable is unavailable. Check Settings.",
      );
    }
    const roots = [
      process.env.ANDROID_SDK_ROOT,
      process.env.ANDROID_HOME,
      path.join(os.homedir(), "Library/Android/sdk"),
      path.join(os.homedir(), "Android/Sdk"),
    ].filter(Boolean) as string[];
    const binaries = [
      ...roots.map((root) => path.join(root, "emulator/emulator")),
      ...(path.isAbsolute(this.adb())
        ? [path.resolve(path.dirname(this.adb()), "../emulator/emulator")]
        : []),
      "emulator",
    ];
    for (const candidate of binaries)
      if (await this.has(candidate)) return candidate;
    fail(
      "emulator-missing",
      "Android emulator executable not found. Set its existing SDK path in Settings → Adapter executables.",
    );
  }
  async names(execute = this.execute) {
    return [
      ...new Set(
        (await execute(await this.binary(), ["-list-avds"])).stdout
          .toString()
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => avdName.test(s)),
      ),
    ];
  }
  async running(port: number, execute = this.execute) {
    const data = (
      await execute(this.adb(), ["-P", String(port), "devices"])
    ).stdout.toString();
    const result: { serial: string; state: string; avdName?: string }[] = [];
    for (const line of data.split(/\r?\n/)) {
      const [serial, state] = line.trim().split(/\s+/);
      if (
        !emulatorSerial.test(serial || "") ||
        !["device", "offline", "unauthorized"].includes(state)
      )
        continue;
      let name: string | undefined;
      try {
        name = (
          await execute(
            this.adb(),
            ["-P", String(port), "-s", serial, "emu", "avd", "name"],
            3000,
          )
        ).stdout
          .toString()
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find((s) => avdName.test(s) && s !== "OK");
      } catch {}
      if (!name) {
        try {
          // Some SDK versions return success with no console output. The
          // immutable boot property identifies the AVD on this same transport.
          const bootName = (
            await execute(
              this.adb(),
              [
                "-P",
                String(port),
                "-s",
                serial,
                "shell",
                "getprop",
                "ro.boot.qemu.avd_name",
              ],
              3000,
            )
          ).stdout
            .toString()
            .trim();
          if (bootName.length <= 256 && avdName.test(bootName)) name = bootName;
        } catch {}
      }
      if (!name) {
        name = await this.hostAvdName(serial, execute);
      }
      result.push({ serial, state, ...(name ? { avdName: name } : {}) });
    }
    return result;
  }
  private processListArgs() {
    const uid = process.getuid?.();
    return uid !== undefined
      ? ["-x", "-u", String(uid), "-o", "pid=,command="]
      : ["-axo", "pid=,command="];
  }
  private async hostAvdName(serial: string, execute = this.execute) {
    const consolePort = /^emulator-(\d+)$/.exec(serial)?.[1];
    if (!consolePort) return undefined;
    const uid = process.getuid?.();
    const listeners = await execute(
      "/usr/sbin/lsof",
      [
        "-nP",
        ...(uid !== undefined ? ["-a", "-u", String(uid)] : []),
        `-iTCP:${consolePort}`,
        "-sTCP:LISTEN",
        "-Fp",
      ],
      5000,
    ).catch(() => undefined);
    const pids = new Set(
      (listeners?.stdout.toString() || "")
        .split(/\r?\n/)
        .map((line) => /^p(\d+)$/.exec(line)?.[1])
        .filter((pid): pid is string => Boolean(pid))
        .map(Number),
    );
    if (!pids.size) return undefined;
    const listing = await execute("/bin/ps", this.processListArgs(), 5000).catch(
      () => undefined,
    );
    if (!listing) return undefined;
    const names = new Set<string>();
    for (const line of listing.stdout.toString().split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!match || !pids.has(Number(match[1]))) continue;
      const command = match[2];
      if (!/(?:^|\/|\s)(?:qemu-system[^\s]*|emulator)(?:\s|$)/.test(command))
        continue;
      const avd = /(?:^|\s)-avd\s+([^\s]+)/.exec(command)?.[1];
      if (avd && avd.length <= 256 && avdName.test(avd)) names.add(avd);
    }
    return names.size === 1 ? [...names][0] : undefined;
  }
  private async locate(d: DeviceConfig, execute = this.execute) {
    if (!isAndroidEmulator(d) || d.connection.type !== "adb")
      fail("unsupported-lifecycle", "This target is not an Android emulator.");
    const c = d.connection;
    const entries = await this.running(c.port, execute);
    const matches = entries.filter((entry) =>
      c.avdName ? entry.avdName === c.avdName : entry.serial === c.serial,
    );
    if (matches.length > 1)
      fail(
        "ambiguous-emulator",
        "Multiple running emulator instances use this AVD. Close duplicates in Android Studio before controlling it.",
        409,
      );
    const found = matches[0];
    if (!c.avdName && found?.avdName) {
      const owner = this.config().devices.find(
        (candidate) => candidate.id !== d.id &&
          candidate.connection.type === "adb" &&
          candidate.connection.avdName === found.avdName,
      );
      if (owner)
        fail(
          "emulator-identity-mismatch",
          `This saved emulator connection now belongs to ${owner.name} (${found.avdName}). Select that device, or configure this device's exact AVD name before controlling it.`,
          409,
        );
    }
    if (
      !found &&
      c.avdName &&
      entries.some((entry) => !entry.avdName)
    )
      fail(
        "emulator-identity-pending",
        "An emulator connection is present but its AVD identity is not available yet. Wait and refresh before launching or closing it.",
        409,
      );
    return found;
  }
  private resolved(
    d: DeviceConfig,
    found: { serial: string; avdName?: string },
  ): DeviceConfig {
    if (d.connection.type !== "adb") return d;
    return {
      ...d,
      connection: {
        ...d.connection,
        serial: found.serial,
        ...(found.avdName ? { avdName: found.avdName } : {}),
      },
    };
  }
  async resolve(
    d: DeviceConfig,
    required = true,
    execute = this.execute,
  ): Promise<DeviceConfig | undefined> {
    if (!isAndroidEmulator(d)) return d;
    const found = await this.locate(d, execute);
    if (found && !found.avdName && required)
      fail(
        "emulator-identity-pending",
        "This emulator's AVD identity is not available yet. Wait and refresh before controlling it.",
        409,
      );
    if (!found || found.state !== "device") {
      if (required)
        fail(
          "emulator-offline",
          "This Android emulator is stopped or still starting. Launch it and wait for boot to finish.",
          409,
        );
      return undefined;
    }
    const resolved = this.resolved(d, found);
    if (required && resolved.connection.type === "adb" && !(await androidBootReady(this.adb(), ["-P", String(resolved.connection.port), "-s", resolved.connection.serial], execute)))
      fail("emulator-not-ready", "This Android emulator is still booting. Wait for its system screen before using its feed or controls.", 409);
    return resolved;
  }
  async prepare(d: DeviceConfig) {
    const found = await this.locate(d);
    if (found && !found.avdName)
      fail(
        "emulator-identity-pending",
        "This emulator's AVD identity is not available yet. Wait and refresh before launching or closing it.",
        409,
      );
    // Persist the AVD identity, never its temporary console-port serial. A
    // stopped AVD may boot on a port saved by a different legacy device row.
    return found?.avdName && d.connection.type === "adb" && !d.connection.avdName
      ? { ...d, connection: { ...d.connection, avdName: found.avdName } }
      : d;
  }
  async inspect(d: DeviceConfig, execute = this.execute) {
    const found = await this.locate(d, execute);
    if (!found) {
      if (
        d.connection.type === "adb" &&
        d.connection.avdName &&
        !(await this.names(execute)).includes(d.connection.avdName)
      )
        return { state: "unavailable" as const };
      return { state: "shutdown" as const };
    }
    const resolved = this.resolved(d, found);
    if (found.state !== "device" || resolved.connection.type !== "adb") {
      this.readyBoots.delete(d.id);
      return { state: "starting" as const, resolved };
    }
    const booted = await this.displayReady(resolved, execute);
    return {
      state: booted ? ("booted" as const) : ("starting" as const),
      resolved,
    };
  }
  private async displayReady(d: DeviceConfig, execute = this.execute) {
    if (d.connection.type !== "adb") return false;
    const args = ["-P", String(d.connection.port), "-s", d.connection.serial];
    if (!(await androidBootReady(this.adb(), args, execute))) {
      this.readyBoots.delete(d.id);
      return false;
    }
    // A kernel boot ID changes across reboot, including a complete reboot
    // between two health polls. Validate the expensive screenshot once per boot.
    const bootId = (await execute(this.adb(), [...args, "shell", "cat", "/proc/sys/kernel/random/boot_id"], 3000).catch(() => ({ stdout: Buffer.from("") }))).stdout.toString().trim();
    const identity = /^[\da-f-]{36}$/i.test(bootId) ? `${d.connection.port}:${d.connection.serial}:${bootId}` : undefined;
    if (identity && this.readyBoots.get(d.id) === identity) return true;
    this.readyBoots.delete(d.id);
    if (!(await androidDisplayReady(this.adb(), args, execute))) return false;
    if (identity) this.readyBoots.set(d.id, identity);
    return true;
  }
  private validateOwnership(
    d: DeviceConfig,
    ownership: SimulatorLaunchOwnership,
  ) {
    const configuredName = d.connection.type === "adb"
      ? d.connection.avdName
      : undefined;
    if (
      ownership.type !== "android-emulator" ||
      !launchMarker.test(ownership.marker) ||
      !avdName.test(ownership.avdName) ||
      ownership.avdName !== configuredName
    )
      fail(
        "emulator-ownership-invalid",
        "The saved Android emulator launch identity does not match this configured AVD. Cleanup will not stop an unverified process.",
        409,
      );
    return ownership;
  }
  private async ownedProcess(
    d: DeviceConfig,
    ownership: SimulatorLaunchOwnership,
  ) {
    const owned = this.validateOwnership(d, ownership);
    const listing = await this.execute("/bin/ps", [
      "-axo",
      "pid=,command=",
    ]);
    const escapedName = owned.avdName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const property = `${launchProperty}=${owned.marker}`;
    const escapedProperty = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const namePattern = new RegExp(`(?:^|\\s)-avd\\s+${escapedName}(?:\\s|$)`);
    const markerPattern = new RegExp(
      `(?:^|\\s)-prop\\s+${escapedProperty}(?:\\s|$)`,
    );
    const matches = listing.stdout
      .toString()
      .split(/\r?\n/)
      .flatMap((line) => {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line);
        return match && namePattern.test(match[2]) && markerPattern.test(match[2])
          ? [Number(match[1])]
          : [];
      });
    if (matches.length > 1)
      fail(
        "ambiguous-owned-emulator",
        "Multiple emulator processes present the same Device Deck launch marker. Cleanup will not guess which process to stop.",
        409,
      );
    return matches[0];
  }
  async hasOwnedProcess(device: DeviceConfig, ownership: SimulatorLaunchOwnership) {
    return Boolean(await this.ownedProcess(device, ownership));
  }
  async findDeckOwnedLaunch(
    d: DeviceConfig,
    execute = this.execute,
  ): Promise<SimulatorLaunchOwnership | undefined> {
    if (!isAndroidEmulator(d) || d.connection.type !== "adb") return undefined;
    const configuredName = d.connection.avdName;
    if (!configuredName || !avdName.test(configuredName)) return undefined;
    const listing = await execute("/bin/ps", this.processListArgs(), 5000).catch(
      () => undefined,
    );
    if (!listing) return undefined;
    const escapedName = configuredName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const namePattern = new RegExp(`(?:^|\\s)-avd\\s+${escapedName}(?:\\s|$)`);
    const markerPattern = new RegExp(
      `(?:^|\\s)-prop\\s+${launchProperty}=([a-f0-9]{32})(?:\\s|$)`,
    );
    const markers: string[] = [];
    for (const line of listing.stdout.toString().split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (
        !match ||
        !/(?:^|\/|\s)(?:qemu-system[^\s]*|emulator)(?:\s|$)/.test(match[2]) ||
        !namePattern.test(match[2])
      )
        continue;
      const marker = markerPattern.exec(match[2])?.[1];
      if (marker) markers.push(marker);
    }
    if (markers.length !== 1) return undefined;
    return {
      type: "android-emulator",
      avdName: configuredName,
      marker: markers[0],
    };
  }

  private async ownsConsole(device: DeviceConfig, serial: string, ownership: SimulatorLaunchOwnership) {
    const port = /^emulator-(\d+)$/.exec(serial)?.[1];
    const pid = await this.ownedProcess(device, ownership);
    if (!port || !pid) return false;
    // Some images omit custom -prop values in the guest. Bind the ADB console port
    // to the exact marker-bearing process before using its pinned transport.
    const listeners = await this.execute("/usr/sbin/lsof",
      ["-nP", "-a", "-p", String(pid), "-iTCP:" + port, "-sTCP:LISTEN", "-Fn"], 5000).catch(() => undefined);
    return Boolean(listeners?.stdout.toString().split(/\r?\n/).some(line =>
      line.startsWith("n") && line.endsWith(":" + port))) && await this.ownedProcess(device, ownership) === pid;
  }
  private async closeOwnedProcess(
    d: DeviceConfig,
    ownership: SimulatorLaunchOwnership,
  ) {
    const pid = await this.ownedProcess(d, ownership);
    if (!pid) return false;
    try {
      this.signal(pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    for (let attempt = 0; attempt < 80; attempt++) {
      if (!(await this.ownedProcess(d, ownership))) return true;
      await this.sleep(100);
    }
    const remainingPid = await this.ownedProcess(d, ownership);
    if (!remainingPid) return true;
    try {
      // The original PID may have exited and been reused while graceful
      // shutdown was pending. Signal only a process that still presents the
      // exact durable marker immediately before escalation.
      this.signal(remainingPid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    await this.sleep(100);
    if (await this.ownedProcess(d, ownership))
      fail(
        "emulator-transition",
        "The Android emulator process owned by this reservation group is still closing. Retry release.",
        409,
      );
    return true;
  }
  private async currentOwnershipMarker(
    d: DeviceConfig,
    serial: string,
    ownership: SimulatorLaunchOwnership,
    transportArgs?: string[],
  ) {
    this.validateOwnership(d, ownership);
    if (d.connection.type !== "adb") return undefined;
    try {
      const marker = (
        await this.execute(
          this.adb(),
          [
            ...(transportArgs || ["-P", String(d.connection.port), "-s", serial]),
            "shell",
            "getprop",
            launchProperty,
          ],
          3000,
        )
      ).stdout.toString().trim();
      return launchMarker.test(marker) ? marker : undefined;
    } catch {
      return undefined;
    }
  }
  private async stopTransport(port: number, serial: string, args: string[]) {
    await this.execute(this.adb(), [...args, "emu", "kill"]);
    for (let attempt = 0; attempt < 30; attempt++) {
      if (!(await this.running(port)).some(entry => entry.serial === serial)) return true;
      await this.sleep(1000);
    }
    fail("emulator-transition", "Android emulator is still closing. Refresh its status before trying again.", 409);
  }
  private async closeAvd(d: DeviceConfig, port: number, pinTransport: boolean, ownership?: SimulatorLaunchOwnership) {
    try {
      const current = await this.locate(d);
      if (!current) return ownership ? await this.closeOwnedProcess(d, ownership) : false;
      if (!current.avdName) fail("emulator-identity-pending", "This emulator's AVD identity is not available yet. Wait and refresh before launching or closing it.", 409);
      const { serial } = current;
      const args = pinTransport
        ? (await freezeAdbTransport(this.resolved(d, current), this.adb(), this.execute)).args
        : ["-P", String(port), "-s", serial];
      if (ownership && await this.currentOwnershipMarker(d, serial, ownership, args) !== ownership.marker)
        fail("emulator-ownership-missing", "The running Android transport does not carry this launch's marker.", 409);
      return await this.stopTransport(port, serial, args);
    } catch (error) {
      if (!ownership) throw error;
      // ADB can stall during discovery, pinning, shutdown or verification. Its serial can be reused.
      // Only a unique process with the saved launch marker and AVD name qualifies for host-side shutdown.
      if (await this.closeOwnedProcess(d, ownership)) return true;
      if (error instanceof DeckError && error.code === "emulator-identity-pending")
        fail("emulator-ownership-missing", "No emulator process carries this launch's marker and AVD name.", 409);
      throw error;
    }
  }
  async control(
    d: DeviceConfig,
    action: "launch" | "close",
    beforeLaunch?: (
      ownership?: SimulatorLaunchOwnership,
    ) => Promise<void>,
    ownership?: SimulatorLaunchOwnership,
    launchOptions: { wipeData?: boolean; headless?: boolean; requireStopped?: boolean; pinTransport?: boolean; coldBoot?: boolean } = {},
  ) {
    if (!isAndroidEmulator(d) || d.connection.type !== "adb")
      fail("unsupported-lifecycle", "This target is not an Android emulator.");
    const c = d.connection;
    if (action === "close") {
      const changed = await this.closeAvd(d, c.port, Boolean(launchOptions.pinTransport), ownership);
      return { deviceId: d.id, action, state: "shutdown" as const, changed };
    }
    const current = await this.locate(d);
    if (current && !current.avdName)
      fail("emulator-identity-pending", "This emulator's AVD identity is not available yet. Wait and refresh before launching or closing it.", 409);
    if ((launchOptions.wipeData || launchOptions.requireStopped) && current)
      fail("emulator-transition", "This AVD started again before cleanup. Close it before retrying; no data was erased.", 409);
    if (launchOptions.coldBoot && current)
      fail("emulator-transition", "This AVD started again before its network recovery cold boot.", 409);
    if (!c.avdName)
      fail(
        "emulator-identity-required",
        "Configure this emulator’s AVD name before launching it. Discover available Android virtual devices or set the AVD name in Edit device.",
        409,
      );
    if (!(await this.names()).includes(c.avdName))
      fail(
        "emulator-unavailable",
        "This AVD is unavailable in the configured Android SDK.",
        409,
      );
    const lowRam = usesAndroidLowRamProfile(d);
    let error: () => string | undefined = () => undefined;
    if (!current) {
      const binary = await this.binary();
      const launchOwnership = beforeLaunch
        ? {
            type: "android-emulator" as const,
            avdName: c.avdName,
            marker: randomBytes(16).toString("hex"),
          }
        : undefined;
      await beforeLaunch?.(launchOwnership);
      error = this.launch(
        binary,
        [
          "-avd",
          c.avdName,
          ...(launchOptions.wipeData ? ["-wipe-data"] : []),
          // Quick Boot snapshots contain the previous guest's RAM and hardware configuration.
          ...(launchOptions.wipeData || launchOptions.coldBoot || lowRam ? ["-no-snapshot"] : []),
          ...(lowRam ? ["-lowram", "-memory", String(lowRamMiB)] : []),
          ...(d.tags?.includes("android-full-ram") &&
          !launchOptions.headless &&
          process.env.DEVICE_DECK_FULL_AVD_AUDIO === "coreaudio"
            ? ["-audio", "coreaudio"] : []),
          ...(launchOptions.headless || process.env.DEVICE_DECK_HEADLESS === "1"
            ? ["-no-window", "-gpu", "software", "-feature", "-Vulkan"] : []),
          ...(launchOwnership
            ? [
                "-crash-report-mode",
                "disabled",
                "-no-metrics",
                "-prop",
                `${launchProperty}=${launchOwnership.marker}`,
              ]
            : []),
        ],
        c.port,
      );
    }
    for (let attempt = 0; attempt < 120; attempt++) {
      if (error()) fail("emulator-launch-failed", error()!, 502);
      const inspected = await this.inspect(d).catch((inspectionError) => {
        if (
          inspectionError instanceof DeckError &&
          [
            "emulator-identity-pending",
            "emulator-not-ready",
            "emulator-offline",
          ].includes(inspectionError.code)
        )
          return undefined;
        throw inspectionError;
      });
      if (
        inspected?.state === "booted" &&
        inspected.resolved?.connection.type === "adb"
      )
        return {
          deviceId: d.id,
          action,
          state: "booted" as const,
          changed: !current,
          serial: inspected.resolved.connection.serial,
        };
      await this.sleep(1000);
    }
    fail(
      "emulator-transition",
      "Android emulator is still starting or its display is not ready. Its process was left running; refresh and wait for Android to finish booting.",
      409,
    );
  }

  async cleanup(d: DeviceConfig, action: "uninstall-apps" | "reset", keepApps?: ReadonlySet<string>) {
    if (!isAndroidEmulator(d) || d.connection.type !== "adb")
      fail("unsupported-cleanup", "Cleanup is supported only for Android emulators.");
    // A cold guest briefly has an ADB serial but no identifiable AVD name.
    // Do not launch another maintenance guest on that server during this interval.
    const port = d.connection.port;
    let queue = this.cleanupQueues.get(port);
    if (!queue) { queue = new SerialQueue(); this.cleanupQueues.set(port, queue); }
    return queue.run(() => this.cleanupAvd(d, action, keepApps));
  }
  private async cleanupAvd(d: DeviceConfig, action: "uninstall-apps" | "reset", keepApps?: ReadonlySet<string>) {
    const device = await this.prepare(d);
    if (device.connection.type !== "adb" || !device.connection.avdName)
      fail("emulator-identity-required", "Configure this emulator's exact AVD name before cleanup.", 409);
    const initial = await this.inspect(device);
    if (initial.state === "unavailable")
      fail("emulator-unavailable", "This AVD is unavailable in the configured Android SDK.", 409);
    if (initial.state !== "booted" && initial.state !== "shutdown")
      fail("emulator-transition", "Wait for this emulator to finish starting or closing before cleanup.", 409);
    if (action === "reset") {
      // Validate the reset executable and configuration before stopping a live AVD.
      if (!(await this.names()).includes(device.connection.avdName))
        fail("emulator-unavailable", "This AVD is unavailable in the configured Android SDK.", 409);
      await this.control(device, "close", undefined, undefined, { pinTransport: true });
    }
    let ownership: SimulatorLaunchOwnership | undefined;
    let removedApps = 0;
    let failure: unknown;
    let restoreFailure: unknown;
    try {
      if (action === "reset" || initial.state === "shutdown") {
        await this.control(device, "launch", async (owned) => {
          ownership = owned;
        }, undefined, { wipeData: action === "reset", headless: true, requireStopped: true });
      }
      const target = await this.resolve(device);
      if (!target || target.connection.type !== "adb")
        fail("emulator-offline", "The emulator is unavailable during cleanup.", 409);
      // Verify identity on the same immutable transport used by every mutation.
      // A replacement AVD reusing this serial receives a different transport ID.
      const { args } = await freezeAdbTransport(target, this.adb(), this.execute);
      if (ownership && (await this.currentOwnershipMarker(device, target.connection.serial, ownership, args)) !== ownership.marker &&
          !await this.ownsConsole(device, target.connection.serial, ownership))
        fail("emulator-ownership-missing", "The temporary emulator was replaced during cleanup. No further apps will be removed.", 409);
      if (action === "uninstall-apps") {
        const packages = await androidUserApps(this.adb(), args, this.execute);
        const errors: string[] = [];
        for (const appId of packages) {
          if (keepApps?.has(appId)) continue;
          try {
            await uninstallAndroidApp(this.adb(), args, appId, this.execute);
            removedApps++;
          } catch (error) {
            errors.push(`${appId}: ${(error as Error).message}`);
          }
        }
        if (errors.length)
          fail("app-uninstall-failed", `${errors.length} app${errors.length === 1 ? "" : "s"} could not be removed. ${errors.slice(0, 5).join("; ")}`, 502);
      }
    } catch (error) {
      failure = error;
    } finally {
      if (ownership) {
        try {
          await this.control(device, "close", undefined, ownership, { pinTransport: true });
        } catch (error) {
          restoreFailure = error;
        }
      }
      this.readyBoots.delete(device.id);
    }
    if (failure || restoreFailure) {
      const detail = [
        failure && (failure as Error).message,
        restoreFailure && `Could not close the temporary emulator: ${(restoreFailure as Error).message}`,
      ].filter(Boolean).join(" ");
      fail("device-cleanup-failed", `${action === "uninstall-apps" ? `Removed ${removedApps} app${removedApps === 1 ? "" : "s"}. ` : "Reset did not finish. "}${detail}`, 502);
    }
    return action === "reset"
      ? { state: "shutdown" as const, warning: "Android reset clears apps, settings and internal user data. Any separate SD-card image is preserved." }
      : { removedApps, state: initial.state };
  }
}
