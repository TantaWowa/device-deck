import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, stat, rm, readFile, copyFile, rmdir } from "node:fs/promises";
import { constants } from "node:fs";
import { performance } from "node:perf_hooks";
import { zodToJsonSchema } from "zod-to-json-schema";
import { version } from "../../../../packages/core/src/version";
import type { DeviceInteraction } from "../../../../packages/core/src/device-interaction";
import {
  ConfigStore,
  SerialQueue,
  sourceIdentity,
  deviceIdentity,
  atomicWrite,
} from "../../../../packages/config/src";
import { UsbKeepAwake } from "../../../../packages/adapters/src/usb-keep-awake";
import { androidAdbPort } from "../../../../packages/adapters/src/android-state";
import { Adapters, root, isAndroidEmulator } from "../../../../packages/adapters/src";
import { supportsWake } from "../../../../packages/core/src/remote";
import {
  run,
  stop,
  type ProcessHandle,
} from "../../../../packages/adapters/src/process";
import {
  CaptureEngine,
  type RecordingHandle,
} from "../../../../packages/capture/src";
import {
  operations,
  matchReservationDevices,
  matchReservationGroup,
  supportsSimulatorLifecycle,
  supportsDeviceCleanup,
  supportsReservationApps,
  canLaunchSimulator,
  fail,
  type Config,
  type Device,
  type DeviceConfig,
  type Session,
  type Artifact,
  type Operation,
  type Snapshot,
  type SourceConfig,
  type Source,
  type ReservationGroup,
  type SimulatorLaunchOwnership,
  warmPoolSettings,
  type DeviceCleanupAction,
  type DeviceCleanupResult,
  DeckError,
} from "../../../../packages/core/src/local/types";
import { decideWarmPool, parseMemoryPressure, type MemoryPressure, type WarmPoolReason } from "./warm-pool";
import { Store } from "./store";
import { InventoryCache } from "./inventory-cache";
import { captureStorage, openCaptureFolder } from "./capture-library";
import { CaptureThumbnails } from "./thumbnails";
import { CaptureCardThumbnails } from "./capture-card-thumbnails";
import { LiveStreams, type LiveTarget, type LiveAuthorization } from "../live";
import { phoneHardwareButtons } from "../../../../packages/core/src/remote";
import type { StreamOpen } from "../../../../packages/core/src/live";
import {
  LicenseManager,
  type EntitlementService,
} from "../../../../packages/licensing/src";

type Job = {
  artifact: Artifact;
  handle: RecordingHandle;
  timer: ReturnType<typeof setTimeout>;
  finishing?: Promise<Artifact>;
};
type GroupReadinessPolicy = {
  timeoutMs: number;
  retryIntervalMs: number;
  sleep: (ms: number) => Promise<void>;
};
type GroupPreparation = { cancelled: boolean; failure?: unknown };
const defaultGroupReadinessPolicy: GroupReadinessPolicy = {
  timeoutMs: 120_000,
  retryIntervalMs: 1_000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
const transientGroupIdentityErrors = new Set([
  "emulator-identity-pending",
  "emulator-not-ready",
  "emulator-offline",
]);
const isTransientGroupIdentityError = (error: unknown) =>
  error instanceof DeckError && transientGroupIdentityErrors.has(error.code);
function rethrowSimulatorTimeout(error: unknown, device: DeviceConfig, operation: string): never {
  const connection = device.connection;
  if (connection.type !== "simulator" || connection.os !== "tvos") throw error;
  if (!(error instanceof DeckError) || error.code !== "adapter-failed" || !/: Timed out after \d+ seconds\.$/.test(error.message))
    throw error;
  fail(
    error.code,
    `${operation} on tvOS simulator ${device.name} (${connection.udid}) failed. ${error.message} ` +
      `Check health on the same Deck with devdeck devices --device=${device.id} --json`,
    error.status,
    error.details,
  );
}
const simulatorProgress = {
  launch: "Simulator booting…",
  close: "Closing simulator…",
  "uninstall-apps": "Uninstalling apps…",
  reset: "Resetting device…",
  slim: "Slimming simulator…",
  restart: "Restarting unresponsive device…",
};
const dailyCleanupLock = "Daily simulator app cleanup";
function dailyCleanupCycle(time: number) {
  const date = new Date(time);
  if (date.getHours() < 3) date.setDate(date.getDate() - 1);
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
}
const warmPoolLock = "Warm pool shutdown in progress";
export class DeckService {
  readonly config: ConfigStore;
  private readonly usbKeepAwake = new UsbKeepAwake(path.join(root, "build/native"), message => this.maintenanceDiagnostic(message));
  readonly adapters: Adapters;
  readonly capture: CaptureEngine;
  private entitlement: EntitlementService;
  get licensing() { return this.entitlement; }
  readonly streams: LiveStreams;
  readonly thumbnails: CaptureThumbnails;
  readonly captureCardThumbnails = new CaptureCardThumbnails();
  store!: Store;
  private control = new Map<string, SerialQueue>();
  private interactions = new Map<string, DeviceInteraction>();
  private global = new SerialQueue();
  private library = new SerialQueue();
  private jobs = new Map<string, Job>();
  private pairings = new Map<
    string,
    { handle: ProcessHandle; timer: ReturnType<typeof setTimeout> }
  >();
  private closing = new Map<string, Promise<Session>>();
  private groupClosing = new Map<string, Promise<ReservationGroup>>();
  private healthCache = new InventoryCache<Device>();
  // Project camera observations frequently; hardware freshness belongs to the
  // shared camera owner, not a second 30-second cache layered on top of it.
  private sourceCache = new InventoryCache<Source>(Date.now, 1000, 30_000);
  private inventoryRevision = "";
  private inventoryConfig?: Config;
  private inventoryReads: Record<string, number> = {};
  private healthPending?: Promise<Device[]>;
  private timer?: ReturnType<typeof setInterval>;
  private warmTimer?: ReturnType<typeof setInterval>;
  private reaping?: Promise<void>;
  private dailyCleanup?: Promise<void>;
  private appCleanupRetry = new Map<string, number>();
  private appCleanupFailures = new Map<string, number>();
  private appCleanupRecoveryAt = new Map<string, number>();
  private fleetHealthWork?: Promise<void>;
  private fleetHealth = new Map<string, { deviceId: string; name: string; checkedAt: number; state: string; detail: string; failures: number; lastRestart?: number }>();
  readonly maintenance = { updating: false, active: 0 };
  private shuttingDown = false;
  private changingConfig = false;
  private simulatorActions = new Map<string, "launch" | "close" | "restart" | DeviceCleanupAction>();
  private readonly groupReadiness: GroupReadinessPolicy;
  diagnostics: string[] = [];
  inventoryDiagnostics() {
    return { requests: { ...this.inventoryReads }, ...this.adapters.inventoryStats(),
      health: this.healthCache.observation(this.config.config.devices.map((d) => d.id)) };
  }
  constructor(
    readonly directory: string,
    configFile = path.join(directory, "config.json"),
    adapters?: Adapters,
    capture?: CaptureEngine,
    private readonly licensingOverride?: EntitlementService,
    groupReadiness: Partial<GroupReadinessPolicy> = {},
    private readonly simulatorMemoryProfile?: string,
    private readonly repairSimulatorPreferences?: () => Promise<void>,
  ) {
    this.config = new ConfigStore(configFile);
    this.adapters = adapters || new Adapters(() => this.config.config);
    this.capture = capture || new CaptureEngine(this.adapters);
    this.thumbnails = new CaptureThumbnails((id) => this.store.artifact(id), () => this.adapters.tool("ffmpeg"));
    this.entitlement = licensingOverride || new LicenseManager(directory);
    this.groupReadiness = {
      ...defaultGroupReadinessPolicy,
      ...groupReadiness,
    };
    this.streams = new LiveStreams({
      resolve: (args) => this.liveTarget(args),
      video: (target, profile) => {
        if (!target.source) fail("source-missing", "Configure a capture source for this device.", 404);
        return this.capture.live(target.device, target.source, profile);
      },
      interactive: (device, profile) => this.adapters.forDevice(device).interactive(true, profile),
      report: (error) => { this.diagnostics.push(error.message); if (this.diagnostics.length > 100) this.diagnostics.shift(); },
      helperIdentity: () => JSON.stringify(this.config.config.tools),
    });
  }
  private syncUsbKeepAwake() {
    const config = this.config.config;
    if (!config.settings.keepUsbDevicesAwake || this.shuttingDown) {
      this.usbKeepAwake.configure();
      return;
    }
    const ports = new Set([androidAdbPort(), ...config.devices.flatMap(d => d.connection.type === "adb" ? [d.connection.port] : [])]);
    this.usbKeepAwake.configure({ adb: this.adapters.tool("adb"), ports: [...ports].sort((a, b) => a - b) });
  }

  private tracksApps(device: DeviceConfig) {
    return this.config.config.settings.reservationAppCleanup && supportsReservationApps(device);
  }
  private async snapshotReservationApps(sessionId: string, device: DeviceConfig) {
    if (!this.tracksApps(device)) return;
    const apps = await this.adapters.reservationApps(device);
    const installed = await apps.list();
    const identity = deviceIdentity(device);
    const prior = device.kind === "virtual" ? this.store.virtualAppBaseline(identity) : undefined;
    const baseline = prior ? installed.filter(id => prior.includes(id)) : installed;
    if (prior) {
      for (const id of installed) if (!prior.includes(id)) await apps.remove(id);
    }
    this.store.transaction(() => {
      this.store.recordReservationApps(sessionId, identity, baseline);
      if (device.kind === "virtual") this.store.setVirtualAppBaseline(identity, baseline);
    });
  }
  private async removeReservationApps(session: Session) {
    const baseline = this.store.reservationApps(session.id);
    if (!baseline) return;
    const device = this.device(session.deviceId);
    if (deviceIdentity(device) !== baseline.identity)
      fail("identity-mismatch", "The reservation's device identity changed before app cleanup.", 409);
    const keep = new Set(baseline.apps);
    let removed = 0;
    if (canLaunchSimulator(device)) {
      const result = await this.adapters.cleanupDevice(device, "uninstall-apps", keep);
      removed = result.removedApps ?? 0;
    } else {
      const apps = await this.adapters.reservationApps(device);
      for (const id of await apps.list(true)) {
        if (keep.has(id)) continue;
        await apps.remove(id);
        removed++;
      }
    }
    this.store.transaction(() => {
      this.store.clearReservationApps(session.id);
      this.store.event({ deviceId: device.id, sessionId: session.id, owner: session.owner,
        action: "reservation-app-cleanup", detail: `Removed ${removed} new apps` });
    });
  }
  private async recoverStuckAppCleanup(session: Session): Promise<boolean> {
    if (this.shuttingDown) return false;
    const device = this.device(session.deviceId);
    const android = isAndroidEmulator(device);
    const appleSimulator = device.kind === "virtual" && device.connection.type === "simulator";
    if (!android && !appleSimulator) return false;
    const lastRecovery = this.appCleanupRecoveryAt.get(session.id) ?? 0;
    if (Date.now() - lastRecovery < 5 * 60_000) return false;
    let ownership: SimulatorLaunchOwnership | undefined;
    if (android) {
      const groupMember = session.groupId
        ? this.store.groups().find((group) => group.id === session.groupId)
            ?.members.find((member) => member.sessionId === session.id)
        : undefined;
      const candidate = this.store.warmDevice(device.id)?.simulatorLaunch ?? groupMember?.simulatorLaunch;
      ownership = await this.adapters.ownedAndroidLaunch(device, candidate);
      if (!ownership) return false;
    }
    const probe = await this.adapters.fleetProbe(device, ownership);
    if (probe.state !== "unresponsive" || !probe.restartable) return false;
    this.appCleanupRecoveryAt.set(session.id, Date.now());
    this.simulatorActions.set(device.id, "close");
    try {
      const source = this.config.config.sources.find((s) => s.id === device.captureSourceId);
      if (source?.kind === "native") await this.capture.closeSource(source);
      await this.adapters.simulator(device, "close", undefined, ownership);
      this.store.dropWarmDevice(device.id);
      this.store.event({
        deviceId: device.id,
        sessionId: session.id,
        owner: session.owner,
        action: "reservation-app-cleanup-recovery",
        detail: android
          ? `Stopped unresponsive Deck-owned Android emulator (${probe.detail}) before retrying app cleanup`
          : `Stopped unresponsive Apple simulator (${probe.detail}) before retrying app cleanup`,
      });
      return true;
    } finally {
      this.simulatorActions.delete(device.id);
      this.invalidateInventory(device.id);
    }
  }
  private async checkSimulatorPreferences(device?: DeviceConfig) {
    if (!this.repairSimulatorPreferences || (device && device.connection.type !== "simulator")) return;
    const prefix = "Apple simulator preferences: ";
    let failure: string | undefined;
    try {
      await this.repairSimulatorPreferences();
    } catch (error) {
      failure = prefix + (error as Error).message;
    }
    this.diagnostics = this.diagnostics.filter((message) => !message.startsWith(prefix));
    if (failure) {
      this.diagnostics.push(failure);
      fail("simulator-preferences", failure, 503);
    }
  }
  async init() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.config.load();
    await this.licensing.init();
    this.store = new Store(path.join(this.directory, "state.sqlite"));
    await this.checkSimulatorPreferences().catch(() => {});
    await this.recover();
    this.syncDailyAppCleanup();
    this.syncUsbKeepAwake();
    this.diagnostics.push(...(await this.adapters.diagnostics()));
    this.timer = setInterval(() => {
      void this.expire().catch((e) => this.diagnostics.push(String(e)));
    }, 1000);
    this.timer.unref();
    this.warmTimer = setInterval(() => {
      void this.reapWarmPool();
      void this.runDailyAppCleanup();
      if (this.config.config.settings.fleetHealthChecks) void this.checkFleetHealth().catch(error => this.maintenanceDiagnostic(String(error)));
      void this.checkSimulatorPreferences().catch(() => {});
    }, 60_000);
    this.warmTimer.unref();
  }
  warmPool() {
    return warmPoolSettings(this.config.config.settings, os.totalmem());
  }
  private queue(id: string) {
    let q = this.control.get(id);
    if (!q) {
      q = new SerialQueue();
      this.control.set(id, q);
    }
    return q;
  }
  private device(id: string) {
    const d = this.config.config.devices.find((d) => d.id === id);
    if (!d) fail("device-not-found", "Device is not configured.", 404);
    return d;
  }
  private preparingGroup(id: string, preparation?: GroupPreparation) {
    const group = this.store.group(id);
    if (
      preparation?.cancelled ||
      this.shuttingDown ||
      group.state !== "preparing" ||
      group.expiresAt <= Date.now() ||
      group.members.some(
        (member) => this.store.session(member.sessionId).state !== "active",
      )
    )
      fail(
        "group-preparation-cancelled",
        "The reservation group expired or was cancelled before every device became ready.",
        409,
      );
    return group;
  }
  private markGroupMemberStarted(
    groupId: string,
    alias: string,
    deviceId: string,
    preparation: GroupPreparation,
    simulatorLaunch?: SimulatorLaunchOwnership,
  ) {
    // This validation and SQLite write are synchronous, so release/expiry
    // cannot interleave between them. Do not acquire the global queue while
    // holding a device queue: global operations may already be waiting for
    // this same device queue.
    const group = this.preparingGroup(groupId, preparation);
    const member = group.members.find((item) => item.alias === alias);
    if (!member || member.deviceId !== deviceId)
      fail(
        "group-member-not-found",
        "Reservation group member changed during preparation.",
        409,
      );
    this.store.setGroupMemberStarted(
      groupId,
      alias,
      true,
      simulatorLaunch,
    );
  }
  private async recycleWarmDevice(
    groupId: string,
    sessionId: string,
    device: DeviceConfig,
    preparation: GroupPreparation,
  ) {
    const group = this.preparingGroup(groupId, preparation);
    const entry = this.store.warmDevice(device.id);
    if (!entry)
      fail(
        "device-not-offline",
        `${device.name} is running and is not a warm-pool device Device Deck can restart for a cold start.`,
        409,
      );
    this.simulatorActions.set(device.id, "close");
    try {
      const source = this.config.config.sources.find((s) => s.id === device.captureSourceId);
      if (source?.kind === "native") await this.capture.closeSource(source);
      await this.adapters.simulator(device, "close", undefined, entry.simulatorLaunch);
      this.store.dropWarmDevice(device.id);
      this.store.event({
        deviceId: device.id,
        sessionId,
        owner: group.owner,
        action: "simulator-close",
        detail: `Recycled warm device for a cold start in reservation group ${groupId}`,
      });
    } finally {
      this.simulatorActions.delete(device.id);
      this.invalidateInventory(device.id);
    }
  }
  private async prepareLeaseNetwork(
    device: DeviceConfig,
    session: Session,
    validate: () => void,
    recordGroupLaunch?: (launch: SimulatorLaunchOwnership) => void,
  ) {
    validate();
    if (!isAndroidEmulator(device)) return device;
    const unhealthy = await this.adapters.emulators.recoverLeaseNetwork(device);
    if (!unhealthy) return device;

    const event = { deviceId: device.id, sessionId: session.id, owner: session.owner };
    let singleLaunch: SimulatorLaunchOwnership | undefined;
    this.simulatorActions.set(device.id, "restart");
    try {
      const source = this.config.config.sources.find(s => s.id === device.captureSourceId);
      if (source?.kind === "native") await this.capture.closeSource(source);
      validate();
      this.store.event({ ...event, action: "android-network-recycle",
        detail: JSON.stringify({ reason: "no-live-ipv4-after-radio-recovery", ...unhealthy.diagnostics }) });
      await unhealthy.stop();
      this.store.dropWarmDevice(device.id);
      await this.adapters.simulator(device, "launch", async (launch) => {
        validate();
        if (!launch) fail("emulator-ownership-missing", "Network recovery needs a marked Android launch.", 409);
        if (recordGroupLaunch) recordGroupLaunch(launch);
        else {
          singleLaunch = launch;
          this.store.putWarmDevice({ deviceId: device.id, simulatorLaunch: launch, lastUsedAt: Date.now() });
        }
      }, undefined, { coldBoot: true });
      validate();
      const fresh = await this.adapters.verifyIdentity(device);
      const failed = await this.adapters.emulators.recoverLeaseNetwork(fresh);
      if (failed)
        fail("emulator-network-unhealthy", `${failed.diagnostics.avdName} still has no UP non-loopback IPv4 interface after one cold restart.`,
          502, failed.diagnostics);
      return fresh;
    } catch (error) {
      this.store.event({ ...event, action: "android-network-recycle-failed", detail: (error as Error).message });
      // Failed groups restore their marked launches together during rollback.
      if (singleLaunch) {
        try {
          await this.adapters.simulator(device, "close", undefined, singleLaunch, { pinTransport: true });
        } catch (cleanupError) {
          fail("cleanup-required", `${(error as Error).message} Could not close the replacement AVD: ${(cleanupError as Error).message}`, 502);
        }
        this.store.dropWarmDevice(device.id);
      }
      throw error;
    } finally {
      this.simulatorActions.delete(device.id);
      this.invalidateInventory(device.id);
    }
  }
  private async readyGroupMember(
    groupId: string,
    alias: string,
    configured: DeviceConfig,
    preparation: GroupPreparation,
  ) {
    await this.checkSimulatorPreferences(configured);
    const deadline = Date.now() + this.groupReadiness.timeoutMs;
    let unavailable: Device | undefined;
    let identityError: unknown;
    let launchAttempted = false;
    while (true) {
      const group = this.preparingGroup(groupId, preparation);
      const current = await this.adapters.inspect(configured);
      unavailable = current;
      identityError = undefined;
      if (current.simulatorState === "unavailable")
        fail(
          "device-not-ready",
          `${current.name} did not become ready: ${current.healthDetail}`,
          502,
        );
      if (current.online) {
        try {
          const resolved = await this.adapters.verifyIdentity(current);
          this.preparingGroup(groupId, preparation);
          return { ...current, connection: resolved.connection };
        } catch (error) {
          if (!isTransientGroupIdentityError(error)) throw error;
          identityError = error;
        }
      }
      if (
        !current.online &&
        current.kind === "virtual" &&
        current.simulatorState === "shutdown" &&
        !launchAttempted
      ) {
        try {
          configured = await this.adapters.prepareSimulator(configured);
        } catch (error) {
          if (!isTransientGroupIdentityError(error)) throw error;
          identityError = error;
        }
        if (!identityError) {
          launchAttempted = true;
          let ownershipRecorded = false;
          this.simulatorActions.set(current.id, "launch");
          try {
            try {
              const lifecycle = await this.adapters.simulator(
                configured,
                "launch",
                async (simulatorLaunch) => {
                  this.markGroupMemberStarted(
                    groupId,
                    alias,
                    current.id,
                    preparation,
                    simulatorLaunch,
                  );
                  ownershipRecorded = true;
                },
              );
              // Test adapters and third-party adapters written against the
              // earlier two-argument hook may not invoke beforeLaunch. Retain
              // durable ownership for a lifecycle that reports a real start.
              if (lifecycle.changed && !ownershipRecorded) {
                this.store.setGroupMemberStarted(groupId, alias, true);
                ownershipRecorded = true;
              }
              if (!lifecycle.changed && ownershipRecorded)
                this.store.setGroupMemberStarted(groupId, alias, false);
            } catch (error) {
              // Another member launching on the same ADB server can appear
              // before its immutable AVD name is readable. If this member has
              // not crossed its beforeLaunch ownership boundary, wait and
              // retry the complete inspect/preflight sequence.
              if (!isTransientGroupIdentityError(error)) throw error;
              if (!ownershipRecorded) launchAttempted = false;
              identityError = error;
            }
          } finally {
            this.simulatorActions.delete(current.id);
            this.invalidateInventory(current.id);
          }
          if (!identityError) continue;
        }
      }
      this.preparingGroup(groupId, preparation);
      const remaining = Math.min(deadline, group.expiresAt) - Date.now();
      if (remaining <= 0) {
        const identity = identityError instanceof DeckError
          ? { code: identityError.code, message: identityError.message }
          : undefined;
        fail(
          "group-device-readiness-timeout",
          `Timed out after ${Math.round(this.groupReadiness.timeoutMs / 1000)} seconds waiting for ${unavailable?.name || configured.name} to become ready: ${identity?.message || unavailable?.healthDetail || "Device readiness could not be verified."}`,
          504,
          {
            groupId,
            alias,
            deviceId: configured.id,
            timeoutMs: this.groupReadiness.timeoutMs,
            healthDetail: unavailable?.healthDetail,
            identityError: identity,
          },
        );
      }
      await this.groupReadiness.sleep(
        Math.min(this.groupReadiness.retryIntervalMs, remaining),
      );
    }
  }
  private source(session: Session): SourceConfig {
    const s = this.config.config.sources.find((s) => s.id === session.sourceId);
    if (!s)
      fail(
        "source-missing",
        "Configure a capture input before reserving this device.",
      );
    return s;
  }
  private configurationProtectedSessions() {
    const groupSessions = new Set(
      this.store
        .groups()
        .filter((group) => group.state !== "closed")
        .flatMap((group) => group.members.map((member) => member.sessionId)),
    );
    return this.store
      .sessions()
      .filter(
        (session) =>
          session.state !== "closed" || groupSessions.has(session.id),
      );
  }
  private deviceHasOpenGroup(deviceId: string) {
    return this.store
      .groups()
      .some(
        (group) =>
          group.state !== "closed" &&
          group.members.some((member) => member.deviceId === deviceId),
      );
  }
  private validateChange = (next: Config, lifecycleDevice?: string) => {
    for (const id of this.simulatorActions.keys()) {
      if (id === lifecycleDevice) continue;
      if (
        JSON.stringify(this.device(id)) !==
        JSON.stringify(next.devices.find((d) => d.id === id)) ||
        JSON.stringify(this.config.config.sources.find((s) => s.id === this.device(id).captureSourceId)) !==
        JSON.stringify(next.sources.find((s) => s.id === this.device(id).captureSourceId))
      )
        fail(
          "device-busy",
          "Wait for simulator maintenance to finish before changing this device.",
          409,
        );
    }
    // A failed group cleanup deliberately leaves closed member sessions under
    // a durable group lock. Keep their configuration stable so a later retry
    // can still resolve and restore every device/source with the same tools.
    const active = this.configurationProtectedSessions();
    for (const s of active) {
      if (
        JSON.stringify(
          this.config.config.devices.find((d) => d.id === s.deviceId),
        ) !== JSON.stringify(next.devices.find((d) => d.id === s.deviceId)) ||
        JSON.stringify(
          this.config.config.sources.find((x) => x.id === s.sourceId),
        ) !== JSON.stringify(next.sources.find((x) => x.id === s.sourceId))
      )
        fail(
          "device-busy",
          "Release the affected session before changing its device or capture binding.",
          409,
        );
    }
    if (
      (active.length || this.simulatorActions.size) &&
      JSON.stringify(next.tools) !== JSON.stringify(this.config.config.tools)
    )
      fail(
        "device-busy",
        "Release sessions and wait for simulator maintenance before changing adapter executables.",
        409,
      );
  };
  private async refresh() {
    await this.global.run(async () => {
      if (await this.config.refresh(this.prepareConfig)) this.invalidateInventory();
      this.changingConfig = false;
    });
  }
  private prepareConfig = async (next: Config) => {
    this.validateChange(next);
    this.changingConfig = true;
    const active = this.configurationProtectedSessions();
    try {
      for (const source of this.config.config.sources) {
        if (active.some((s) => s.sourceId === source.id)) continue;
        const device = this.config.config.devices.find(
          (d) => d.captureSourceId === source.id,
        );
        if (device)
          await this.queue(device.id).run(() =>
            this.capture.closeSource(source),
          );
        else
          await this.queue(`source:${source.id}`).run(() =>
            this.capture.closeSource(source),
          );
      }
    } catch (e) {
      this.changingConfig = false;
      throw e;
    }
  };
  private invalidateInventory(deviceId?: string) {
    const current = this.config.config, previous = this.inventoryConfig;
    const configChanged = this.inventoryRevision !== this.config.revision;
    if (configChanged) {
      this.syncDailyAppCleanup();
      this.syncUsbKeepAwake();
    }
    const sameTools = previous && JSON.stringify(previous.tools) === JSON.stringify(current.tools);
    const sameSource = (id?: string | null) => !id || JSON.stringify(previous?.sources.find((s) => s.id === id)) === JSON.stringify(current.sources.find((s) => s.id === id));
    const preservedDevices = sameTools ? current.devices.filter((d) =>
      JSON.stringify(previous.devices.find((old) => old.id === d.id)) === JSON.stringify(d) && sameSource(d.captureSourceId),
    ).map((d) => d.id) : [];
    const preservedSources = sameTools ? current.sources.filter((s) => sameSource(s.id) &&
      (s.kind !== "native" || !s.deviceId || preservedDevices.includes(s.deviceId)),
    ).map((s) => s.id) : [];
    const affectedSources = current.sources.filter((s) => s.kind === "native" && s.deviceId === deviceId ||
      current.devices.some((d) => d.id === deviceId && d.captureSourceId === s.id)).map((s) => s.id);
    this.inventoryRevision = this.config.revision;
    this.inventoryConfig = structuredClone(current);
    // Retain known facts for unchanged identities. A lifecycle action expires
    // only its target; unrelated live feeds must not become unknown mid-refresh.
    this.healthCache.invalidate(preservedDevices, deviceId ? [deviceId] : configChanged ? [] : preservedDevices);
    this.sourceCache.invalidate(preservedSources, deviceId ? affectedSources : configChanged ? [] : preservedSources);
    this.adapters.invalidateInventory(deviceId);
  }
  private configuredHealth(devices = this.config.config.devices): Device[] {
    const rows = new Map(this.healthCache.peek(devices.map((d) => d.id)).map((d) => [d.id, d]));
    return this.decorate(devices.map((d) => ({
      ...(rows.get(d.id) || { ...d, online: false, locked: false, capabilities: [], healthDetail: "Checking device status…" }),
      observation: this.healthCache.observation([d.id]),
    })));
  }
  private refreshHealth(devices = this.config.config.devices, force = false) {
    const due = force ? devices : devices.filter((d) => this.healthCache.observation([d.id]).stale);
    const ids = due.map((d) => d.id);
    const captured = structuredClone(due);
    const work = this.healthCache.refresh(ids, (signal, publish) => this.adapters.inspectAll(captured, signal, publish), force);
    const pending = work.then(() => this.configuredHealth(devices));
    this.healthPending = pending;
    void pending.finally(() => { if (this.healthPending === pending) this.healthPending = undefined; });
    return pending;
  }
  async devices(force = false): Promise<Device[]> {
    if (this.inventoryRevision !== this.config.revision) this.invalidateInventory();
    await this.refreshHealth(this.config.config.devices, force);
    // A scoped snapshot may have owned the previous shared cycle. A synchronous
    // caller needs its missing scope observed, not the other request's promise.
    const observed = new Set(this.healthCache.peek(this.config.config.devices.map((d) => d.id)).map((d) => d.id));
    if (this.config.config.devices.some((d) => !observed.has(d.id)))
      await this.refreshHealth(this.config.config.devices, force);
    return this.configuredHealth();
  }
  private decorate(ds: Device[]) {
    return ds.map((d) => {
      const action = this.simulatorActions.get(d.id);
      return {
        ...d,
        ...(action ? {
          online: false,
          readiness: action === "launch" ? "starting" as const : "offline" as const,
          capabilities: [],
          gestureCapabilities: [],
          simulatorState: action === "slim" ? d.simulatorState
            : action === "launch" ? "starting" as const : "stopping" as const,
          healthDetail: simulatorProgress[action],
        } : {}),
        locked: !!this.store.lockReason(d.id),
        lockReason: this.store.lockReason(d.id),
      };
    });
  }
  async snapshot(deviceIds?: string[]): Promise<Snapshot> {
    await this.refresh();
    if (this.inventoryRevision !== this.config.revision) this.invalidateInventory();
    const selected = deviceIds ? new Set(deviceIds) : null;
    const configured = this.config.config.devices.filter((d) => !selected || selected.has(d.id));
    const configuredSources = this.config.config.sources.filter((s) => !selected || configured.some((d) => d.captureSourceId === s.id));
    void this.refreshHealth(configured);
    const capturedSources = structuredClone(configuredSources);
    void this.sourceCache.refresh(configuredSources.map((s) => s.id), () => this.adapters.inspectSources(capturedSources));
    const devices = this.configuredHealth(configured);
    const cachedSources = new Map(this.sourceCache.peek(configuredSources.map((s) => s.id)).map((s) => [s.id, s]));
    const sources: Source[] = configuredSources.map((s) => {
      const cached = cachedSources.get(s.id);
      const current = this.sourceCache.observation([s.id]);
      const observation = cached?.observation || current;
      return {
        ...(cached || { ...s, status: "unknown" as const, detail: "Checking capture source…" }),
        observation: { ...observation, refreshing: current.refreshing,
          stale: observation.observedAt === null || Date.now() - observation.observedAt >= 30_000 || Boolean(observation.error) },
      };
    });
    for (const d of devices) {
      const source = sources.find((s) => s.id === d.captureSourceId);
      if (!source || source.status === "missing")
        d.capabilities = d.capabilities.filter((c) => !["preview", "screenshot", "record"].includes(c));
      if (source?.kind === "native" && !d.online && d.observation?.observedAt !== null) source.status = "missing";
    }
    return {
      version,
      mode: "local",
      inventoryObservation: this.healthCache.observation(configured.map((d) => d.id)),
      license: this.licensing.status(),
      devices,
      sources,
      sessions: this.store.sessions(),
      reservationGroups: this.store.groups(),
      artifacts: this.store.artifacts(),
      events: this.store.events(),
      inputs: this.store.inputs(),
      config: this.config.config,
      configRevision: this.config.revision,
      configError: this.config.error,
      diagnostics: this.diagnostics,
      recordings: [...this.jobs.values()]
        .filter((j) => !j.finishing)
        .map((j) => ({
          id: j.artifact.id,
          deviceId: j.artifact.deviceId,
          sessionId: j.artifact.sessionId,
          startedAt: j.handle.startedAt,
        })),
      reports: this.store.reports(),
    };
  }
  async execute(
    operation: Operation,
    value: unknown,
    origin: Artifact["origin"] = "API",
    authorize?: LiveAuthorization,
  ): Promise<unknown> {
    if (this.shuttingDown)
      fail("service-stopping", "Service is stopping.", 503);
    const args = operations[operation]?.parse(value) as any;
    if (!args) fail("unknown-operation", "Unknown operation.", 404);
    switch (operation) {
      case "api.describe":
        return { version, operations: Object.fromEntries(Object.entries(operations).map(([name, schema]) => [name, zodToJsonSchema(schema, { $refStrategy: "none" })])),
          workflow: "Reserve the device, call devices.capabilities with the lease, then use supported apps, ui, control, logs and capture operations. Release the same lease when finished. Native test suites retain their own frameworks. A locked Mac desktop does not establish a device transport failure." };
      case "devices.capabilities":
      case "ui.read":
      case "logs.read":
      case "apps.state":
      case "apps.launch":
        return this.withLease(args, async (session) => {
          const device = this.device(session.deviceId);
          const adapter = this.interactions.get(session.id) ?? this.adapters.forDevice(device, {
            opened: (wdaSessionId) => this.store.putOwnedInteraction({ sessionId: session.id, device, wdaSessionId }),
            closed: () => this.store.clearOwnedInteraction(session.id),
          });
          this.interactions.set(session.id, adapter);
          const startedAt = new Date().toISOString();
          if (authorize && !await authorize()) fail("unauthorized", "Device access expired before dispatch.", 401);
          const identity = JSON.stringify(device), tools = JSON.stringify(this.config.config.tools);
          const validate = () => {
            this.store.validate(args.sessionId, args.leaseToken);
            if (this.changingConfig || identity !== JSON.stringify(this.device(device.id)) || tools !== JSON.stringify(this.config.config.tools))
              fail("configuration-changing", "The device or tools changed during observation. Retry with the current configuration.", 409);
            if (this.store.lockReason(device.id)) fail("device-locked", "Device is locked for maintenance.", 409);
          };
          validate();
          const payload = operation === "devices.capabilities" ? { ...adapter.capabilities, device: await this.adapters.inspect(device) }
            : operation === "ui.read" ? await adapter.ui(args)
            : operation === "logs.read" ? await adapter.logs(args.options)
            : operation === "apps.state" ? await adapter.appState(args.appId)
            : await this.streams.withHardwareInput(session.id, async () => {
              validate();
              if (authorize && !await authorize()) fail("unauthorized", "Device access expired before app launch.", 401);
              validate();
              return adapter.launch(args.appId, args.arguments);
            });
          validate();
          if (authorize && !await authorize()) fail("unauthorized", "Device access expired during observation.", 401);
          validate();
          return { result: payload, observation: { id: randomUUID(), deviceId: device.id, sessionId: session.id,
            backend: adapter.capabilities.backend, startedAt, finishedAt: new Date().toISOString(),
            sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex") } };
        });
      case "fleet.health":
        await this.checkFleetHealth();
        return this.config.config.devices.map(device => this.fleetHealth.get(deviceIdentity(device)) ??
          { deviceId: device.id, name: device.name, state: "unchecked" });
      case "inventory":
        this.inventoryReads[`inventory:${origin}`] = (this.inventoryReads[`inventory:${origin}`] || 0) + 1;
        return this.snapshot(args.deviceIds);
      case "license.status":
        return this.licensing.status();
      case "license.activate":
        try {
          return await this.licensing.activate(args.key);
        } catch (e) {
          fail("license-activation-failed", (e as Error).message, 400);
        }
      case "license.refresh": {
        const status = await this.licensing.refresh();
        return status;
      }
      case "license.deactivate": {
        const status = await this.licensing.deactivate();
        return status;
      }
      case "reports.get":
        try {
          return this.store.reports(args);
        } catch (e) {
          fail("invalid-range", (e as Error).message, 400);
        }
      case "capture-cards.list": {
        this.inventoryReads[`capture-cards:${origin}`] = (this.inventoryReads[`capture-cards:${origin}`] || 0) + 1;
        await this.refresh();
        const cards = await this.adapters.captureCards(this.config.config.sources, args.refresh === true);
        const ignored = new Set(this.config.config.ignoredCaptureCardIds);
        return { ...cards, sources: cards.sources.filter((card) => !card.uniqueId || !ignored.has(card.uniqueId)) };
      }
      case "discover":
        this.inventoryReads[`discover:${origin}`] = (this.inventoryReads[`discover:${origin}`] || 0) + 1;
        return this.adapters.discover(args.refresh === true);
      case "config.get":
        await this.refresh();
        return {
          config: this.config.config,
          revision: this.config.revision,
          error: this.config.error,
          file: this.config.file,
        };
      case "config.save":
        return this.global.run(async () => {
          const saved = await this.config
            .save(args.config, args.revision, this.prepareConfig)
            .finally(() => {
              this.changingConfig = false;
            });
          this.invalidateInventory();
          this.store.event({
            deviceId: "",
            owner: origin,
            action: "configuration",
            detail: "Saved configuration",
          });
          return saved;
        });
      case "sessions.reserve": {
        await this.expire();
        await this.refresh();
        const { reservation, device } = await this.global.run(async () => {
          const matches = matchReservationDevices(
            await this.devices(),
            this.store.sessions(),
            args.selector,
            this.config.config.settings.defaultAndroidAvdMemoryProfile,
          );
          if (!matches.length)
            fail("no-match", "No configured device matches the selector.", 404);
          if (matches.length !== 1)
            fail(
              "ambiguous-match",
              "Select one device by name or ID.",
              409,
              matches.map((d) => ({ id: d.id, name: d.name })),
            );
          if (this.simulatorActions.has(matches[0].id))
            fail("device-offline", matches[0].healthDetail, 409);
          if (this.store.lockReason(matches[0].id))
            fail("device-locked", "Device is locked for maintenance.", 409);
          const d = await this.adapters.inspect(this.device(matches[0].id));
          if (!d.online) fail("device-offline", d.healthDetail, 409);
          if (!matchReservationDevices(this.decorate([d]), this.store.sessions(), args.selector, this.config.config.settings.defaultAndroidAvdMemoryProfile).length)
            fail("no-match", "The device no longer matches the requested state or capabilities. Refresh and select it again.", 409);
          await this.checkSimulatorPreferences(d);
          let device: DeviceConfig = d;
          if (supportsSimulatorLifecycle(d) && d.connection.type === "adb") {
            const configured = this.device(d.id);
            const resolved = await this.adapters.verifyIdentity(configured);
            if (
              configured.connection.type !== "adb" ||
              resolved.connection.type !== "adb" ||
              !resolved.connection.avdName
            )
              fail(
                "emulator-identity-required",
                "Wait for this emulator's AVD identity to become available before reserving it. Discover again or set its exact AVD name in Edit device.",
                409,
              );
            device = { ...resolved, inputMode: d.inputMode ?? resolved.inputMode };
            const connection = {
              ...configured.connection,
              avdName: configured.connection.avdName || resolved.connection.avdName,
            };
            if (
              JSON.stringify(configured.connection) !==
              JSON.stringify(connection)
            ) {
              const next = structuredClone(this.config.config);
              next.devices = next.devices.map((device) =>
                device.id === d.id
                  ? { ...device, connection }
                  : device,
              );
              await this.config.save(
                next,
                this.config.revision,
                this.validateChange,
              );
              this.invalidateInventory(d.id);
            }
          }
          const source = this.config.config.sources.find(
            (s) => s.id === d.captureSourceId,
          );
          try {
            const reservation = this.store.reserve(
              d.id,
              source?.id || null,
              source ? sourceIdentity(source) : null,
              args.owner,
              args.reason,
              args.ttlMinutes || this.config.config.settings.ttl,
              Infinity,
            );
            return { reservation, device };
          } catch (e) {
            this.store.event({
              deviceId: d.id,
              owner: args.owner,
              action: "contention",
              detail: (e as Error).message,
            });
            throw e;
          }
        });
        if (!this.tracksApps(device) && !(this.simulatorMemoryProfile && device.connection.type === "simulator") && !isAndroidEmulator(device))
          return reservation;
        try {
          return await this.queue(device.id).run(async () => {
            const validate = () => this.store.validate(reservation.session.id, reservation.leaseToken);
            const ready = await this.prepareLeaseNetwork(device, reservation.session, validate);
            await this.adapters.verifySimulatorMemoryProfile(ready, this.simulatorMemoryProfile);
            await this.snapshotReservationApps(reservation.session.id, ready);
            validate();
            return reservation;
          });
        } catch (error) {
          await this.closeSession(reservation.session.id, "Reservation preparation failed");
          throw error;
        }
      }
      case "sessions.reserveGroup": {
        const { leaseToken: _leaseToken, ...manifest } = args;
        const requestHash = createHash("sha256")
          .update(JSON.stringify(manifest))
          .digest("hex");
        const existingReservation = () => {
          if (!this.store.groups().some((group) => group.id === args.groupId))
            return undefined;
          const group = this.store.validateGroup(
            args.groupId,
            args.leaseToken,
            true,
          );
          if (group.requestHash !== requestHash)
            fail(
              "group-conflict",
              "This group ID and credential already belong to a different reservation request.",
              409,
            );
          if (group.state === "preparing")
            fail(
              "group-preparing",
              "This reservation request is still preparing. Keep its result-file credential and retry shortly, or release it.",
              409,
            );
          if (group.state !== "active")
            fail(
              "group-not-active",
              `This reservation group is ${group.state}. Use a new unique run attempt ID.`,
              409,
            );
          return group;
        };
        const replayReservation = async (existing: ReservationGroup) => {
          const entries = await Promise.all(
            existing.members.map(async (member) => {
              const configured = this.device(member.deviceId);
              await this.checkSimulatorPreferences(configured);
              const inspected = await this.adapters.inspect(configured);
              if (!inspected.online)
                fail(
                  "group-not-ready",
                  `Reservation group member ${member.alias} is no longer ready: ${inspected.healthDetail}`,
                  409,
                );
              const resolved = member.binding ??
                await this.adapters.verifyIdentity(inspected);
              const simulatorMemoryProfile = await this.adapters.verifySimulatorMemoryProfile({ ...configured, connection: resolved.connection }, this.simulatorMemoryProfile);
              return [
                member.alias,
                {
                  sessionId: member.sessionId,
                  id: resolved.id,
                  name: resolved.name,
                  platform: resolved.platform,
                  kind: resolved.kind,
                  connection: resolved.connection,
                  ...(simulatorMemoryProfile && { simulatorMemoryProfile }),
                  startedByGroup: member.startedByGroup,
                },
              ] as const;
            }),
          );
          await this.global.run(async () => {
            const current = this.store.validateGroup(
              existing.id,
              args.leaseToken,
            );
            if (
              current.requestHash !== requestHash ||
              current.members.some(
                (member) =>
                  this.store.session(member.sessionId).state !== "active",
              )
            )
              fail(
                "group-not-active",
                "The reservation group changed while its ready bindings were being read.",
                409,
              );
          });
          return {
            groupId: existing.id,
            leaseToken: args.leaseToken,
            createdAt: existing.createdAt,
            expiresAt: existing.expiresAt,
            devices: Object.fromEntries(entries),
          };
        };
        await this.expire();
        await this.refresh();
        const existing = await this.global.run(async () =>
          existingReservation(),
        );
        if (existing) return replayReservation(existing);
        const admission = await this.global.run(async () => {
          // The initial replay check and admission are separate queue turns.
          // Another identical caller may have claimed this group between them,
          // so resolve that group before matching devices or attempting a new
          // Store transaction.
          const raced = existingReservation();
          if (raced)
            return { kind: "existing" as const, group: raced };
          const observed = await this.devices(true);
          const eligible = observed.filter((device) =>
            device.online ||
            (device.kind === "virtual" &&
              supportsSimulatorLifecycle(device) &&
              canLaunchSimulator(device) &&
              ["shutdown", "starting"].includes(device.simulatorState || "")),
          );
          const selected = matchReservationGroup(
            eligible,
            this.store.sessions(),
            args.requests,
            (device) => {
              const source = this.config.config.sources.find(
                (candidate) => candidate.id === device.captureSourceId,
              );
              return source ? sourceIdentity(source) : undefined;
            },
            // A cold-start (`state: offline`) request may take an idle warm
            // device: it is shut down and started again for this group.
            (device) =>
              Boolean(this.store.warmDevice(device.id)) &&
              !this.simulatorActions.has(device.id) &&
              !this.deviceHasOpenGroup(device.id) &&
              !this.streams.viewing(device.id),
            this.config.config.settings.defaultAndroidAvdMemoryProfile,
          );
          if (!selected)
            fail(
              "group-no-match",
              "The complete requested device set is not currently available. Physical devices must be online; configured virtual devices may be started automatically.",
              409,
              Object.fromEntries(
                Object.keys(args.requests).map((alias) => {
                  const requested = args.requests[alias].selector;
                  const selector = requested.state === "free"
                    ? { ...requested, state: undefined }
                    : requested;
                  const matches = matchReservationDevices(
                    observed,
                    this.store.sessions(),
                    selector,
                    this.config.config.settings.defaultAndroidAvdMemoryProfile,
                  );
                  return [
                    alias,
                    {
                      selector: requested,
                      matchingConfigured: matches.map((device) => {
                        const session = this.store.sessions().find(
                          (item) =>
                            item.deviceId === device.id && item.state !== "closed",
                        );
                        const usable =
                          !session &&
                          !device.locked &&
                          (device.online ||
                            (device.kind === "virtual" &&
                              supportsSimulatorLifecycle(device) &&
                              canLaunchSimulator(device) &&
                              ["shutdown", "starting"].includes(
                                device.simulatorState || "",
                              )));
                        return {
                          id: device.id,
                          name: device.name,
                          usable,
                          online: device.online,
                          ...(!usable
                            ? {
                                reason: session
                                  ? `reserved by ${session.owner}`
                                  : device.locked
                                    ? `locked: ${device.lockReason || "maintenance"}`
                                    : device.kind === "physical"
                                      ? "physical device is offline"
                                      : !supportsSimulatorLifecycle(device) || !canLaunchSimulator(device)
                                        ? "virtual device cannot be launched from its saved identity"
                                        : device.simulatorState === "unavailable"
                                          ? "virtual device runtime is unavailable"
                                          : device.simulatorState === "starting"
                                            ? device.healthDetail
                                            : "virtual device state could not be verified",
                              }
                            : {}),
                        };
                      }),
                    },
                  ];
                }),
              ),
            );
          const next = structuredClone(this.config.config);
          let learnedIdentity = false;
          for (const selectedDevice of Object.values(selected)) {
            const configured = next.devices.find((device) => device.id === selectedDevice.id);
            if (
              configured?.connection.type === "adb" &&
              selectedDevice.connection.type === "adb" &&
              !configured.connection.avdName &&
              selectedDevice.connection.avdName
            ) {
              configured.connection.avdName = selectedDevice.connection.avdName;
              learnedIdentity = true;
            }
          }
          if (learnedIdentity) {
            await this.config.save(next, this.config.revision, this.validateChange);
            this.invalidateInventory();
          }
          const members = Object.entries(selected).map(([alias, device]) => {
            const source = this.config.config.sources.find(
              (candidate) => candidate.id === device.captureSourceId,
            );
            return {
              alias,
              deviceId: device.id,
              sourceId: source?.id || null,
              sourceKey: source ? sourceIdentity(source) : null,
            };
          });
          let acquired;
          try {
            acquired = this.store.reserveGroup(
              args.groupId,
              members,
              args.owner,
              args.reason,
              requestHash,
              args.ttlMinutes || this.config.config.settings.ttl,
              args.leaseToken,
              Infinity,
            );
          } catch (error) {
            this.store.event({
              deviceId: "",
              owner: args.owner,
              action: "contention",
              detail: `Reservation group ${args.groupId}: ${(error as Error).message}`,
            });
            throw error;
          }
          const recycle = new Set(
            Object.entries(selected)
              .filter(([alias, device]) => args.requests[alias].selector.state === "offline" && device.online)
              .map(([alias]) => alias),
          );
          return { kind: "claimed" as const, ...acquired, selected, recycle };
        });
        if (admission.kind === "existing")
          return replayReservation(admission.group);
        const claimed = admission;
        const preparation: GroupPreparation = { cancelled: false };
        const prepared = await Promise.allSettled(
          Object.entries(claimed.selected).map(async ([alias, observed]) => {
            const member = claimed.group.members.find((item) => item.alias === alias)!;
            return this.queue(observed.id).run(async () => {
              try {
                const groupId = claimed.group.id;
                if (claimed.recycle.has(alias))
                  await this.recycleWarmDevice(
                    groupId,
                    member.sessionId,
                    this.device(observed.id),
                    preparation,
                  );
                const current = await this.readyGroupMember(
                  groupId,
                  alias,
                  this.device(observed.id),
                  preparation,
                );
                const device = await this.prepareLeaseNetwork(
                  current,
                  this.store.session(member.sessionId),
                  () => this.preparingGroup(groupId, preparation),
                  launch => this.markGroupMemberStarted(groupId, alias, current.id, preparation, launch),
                );
                const simulatorMemoryProfile = await this.adapters.verifySimulatorMemoryProfile(device, this.simulatorMemoryProfile);
                this.preparingGroup(groupId, preparation);
                await this.snapshotReservationApps(member.sessionId, device);
                return { alias, member, device, simulatorMemoryProfile };
              } catch (error) {
                if (!preparation.cancelled) {
                  preparation.cancelled = true;
                  preparation.failure = error;
                }
                throw error;
              }
            });
          }),
        );
        const failed = prepared.find(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        );
        if (failed) {
          const failure = preparation.failure ?? failed.reason;
          const message = (failure as Error).message;
          try {
            await this.closeReservationGroup(
              claimed.group.id,
              `Preparation failed: ${message}`,
            );
          } catch (cleanupError) {
            fail(
              "cleanup-required",
              `Reservation preparation failed (${message}) and automatic cleanup needs attention: ${(cleanupError as Error).message}`,
              502,
            );
          }
          throw failure;
        }
        const activated = await this.global.run(async () => {
          const current = this.store.group(claimed.group.id);
          if (
            current.state !== "preparing" ||
            current.expiresAt <= Date.now() ||
            this.shuttingDown ||
            current.members.some(
              (member) => this.store.session(member.sessionId).state !== "active",
            )
          )
            return undefined;
          for (const result of prepared) {
            const { alias, device } = (
              result as PromiseFulfilledResult<any>
            ).value;
            const member = current.members.find((item) => item.alias === alias)!;
            member.binding = {
              id: device.id,
              name: device.name,
              platform: device.platform,
              kind: device.kind,
              connection: device.connection,
            };
          }
          current.state = "active";
          this.store.putGroup(current);
          return current;
        });
        if (!activated) {
          await this.closeReservationGroup(
            claimed.group.id,
            "Reservation group expired or was cancelled during preparation",
          );
          fail(
            "group-preparation-cancelled",
            "The reservation group expired or was cancelled before every device became ready.",
            409,
          );
        }
        const devices = Object.fromEntries(
          prepared.map((result) => {
            const { alias, device, simulatorMemoryProfile } = (result as PromiseFulfilledResult<any>).value;
            const member = activated.members.find((item) => item.alias === alias)!;
            return [
              alias,
              {
                sessionId: member.sessionId,
                id: device.id,
                name: device.name,
                platform: device.platform,
                kind: device.kind,
                connection: device.connection,
                ...(simulatorMemoryProfile && { simulatorMemoryProfile }),
                startedByGroup: member.startedByGroup,
              },
            ];
          }),
        );
        return {
          groupId: claimed.group.id,
          leaseToken: claimed.leaseToken,
          createdAt: claimed.group.createdAt,
          expiresAt: claimed.group.expiresAt,
          devices,
        };
      }
      case "sessions.renewGroup": {
        const expiresAt = Date.now() +
          (args.ttlMinutes || this.config.config.settings.ttl) * 60000;
        const group = await this.global.run(async () =>
          this.store.renewGroup(
            args.groupId,
            args.leaseToken,
            expiresAt,
            () => {},
          ),
        );
        return { groupId: group.id, expiresAt: group.expiresAt };
      }
      case "sessions.releaseGroup": {
        this.store.validateGroup(args.groupId, args.leaseToken, true);
        const group = await this.closeReservationGroup(args.groupId, "Released");
        return { groupId: group.id, state: group.state, releasedAt: group.endedAt };
      }
      case "sessions.renew": {
        const s = this.store.validate(args.sessionId, args.leaseToken);
        if (s.groupId)
          fail("group-owned", "Renew this session through its reservation group.", 409);
        s.expiresAt =
          Date.now() +
          (args.ttlMinutes || this.config.config.settings.ttl) * 60000;
        this.store.putSession(s);
        return s;
      }
      case "sessions.release": {
        const s = this.store.validate(args.sessionId, args.leaseToken, true);
        if (s.groupId)
          fail("group-owned", "Release this session through its reservation group.", 409);
        return this.closeSession(s.id, "Released");
      }
      case "sessions.takeover": {
        this.device(args.deviceId);
        const active = this.store
          .sessions()
          .find((s) => s.deviceId === args.deviceId && s.state !== "closed");
        if (active?.groupId)
          fail("group-owned", "Release the owning reservation group before taking this device.", 409);
        if (active)
          await this.closeSession(
            active.id,
            `Taken over by ${args.owner}: ${args.reason}`,
          );
        this.store.event({
          deviceId: args.deviceId,
          owner: args.owner,
          action: "takeover",
          detail: args.reason,
        });
        return this.execute(
          "sessions.reserve",
          {
            selector: { device: args.deviceId },
            owner: args.owner,
            reason: args.reason,
          },
          origin,
        );
      }
      case "devices.wake": {
        await this.refresh();
        const validate = () => {
          if (this.changingConfig || this.shuttingDown)
            fail(
              "configuration-changing",
              "Wait for the current configuration change.",
              409,
            );
          const device = this.device(args.deviceId);
          if (!supportsWake(device))
            fail(
              "unsupported-capability",
              "Wake is not supported for this device connection.",
            );
          if (this.store.lockReason(device.id))
            fail("device-locked", "Device is locked for maintenance.", 409);
          const session = this.store.sessions().find(
            (s) => s.deviceId === device.id && s.state !== "closed",
          );
          if (
            args.sessionId &&
            (!session ||
              session.id !== args.sessionId ||
              session.state !== "active" ||
              session.expiresAt <= Date.now())
          )
            fail(
              "stale-wake",
              "This reservation changed or ended. Review the device before waking it again.",
              409,
            );
          if (session && (!args.sessionId || args.confirmed !== true))
            fail(
              "device-reserved",
              `Reserved by ${session.owner}. Waking may interrupt their work. Confirm wake with the current sessionId to continue without taking the reservation.`,
              409,
            );
          return { device, session };
        };
        validate();
        // Admission and config changes use global -> device order too. Keep that
        // order across adapter identity checks so no new lease starts mid-wake.
        return this.global.run(() =>
          this.queue(args.deviceId).run(async () => {
            const { device, session } = validate();
            try {
              const result = await this.adapters.wake(device);
              this.store.event({
                deviceId: device.id,
                sessionId: session?.id,
                owner: origin,
                action: "wake",
                detail: `Wake attempted: ${result.method}`,
              });
              return {
                deviceId: device.id,
                status: "attempted",
                method: result.method,
                ...(session ? { sessionId: session.id } : {}),
              };
            } catch (error) {
              this.store.event({
                deviceId: device.id,
                sessionId: session?.id,
                owner: origin,
                action: "wake-failed",
                detail: `Wake attempt failed: ${(error as Error).message}`,
              });
              throw error;
            } finally {
              if (this.healthPending) await this.healthPending.catch(() => {});
              this.invalidateInventory(args.deviceId);
            }
          }),
        );
      }
      case "devices.simulator": {
        await this.refresh();
        const device = await this.global.run(async () => {
          if (this.changingConfig || this.shuttingDown)
            fail(
              "configuration-changing",
              "Wait for the current configuration change.",
              409,
            );
          let device = this.device(args.deviceId);
          if (!supportsSimulatorLifecycle(device))
            fail(
              "unsupported-lifecycle",
              "Launch and close are supported for configured Apple iOS/tvOS simulators and Android emulators.",
            );
          if (args.action === "close" && args.confirmed !== true)
            fail(
              "confirmation-required",
              "Confirm before closing this simulator.",
            );
          const session = this.store
            .sessions()
            .find((s) => s.deviceId === device.id && s.state !== "closed");
          if (session)
            fail(
              "device-reserved",
              `Reserved by ${session.owner}. End its session and save any recording before ${args.action === "launch" ? "launching" : "closing"} the simulator.`,
              409,
            );
          if (this.store.lockReason(device.id))
            fail(
              "device-locked",
              "Unlock this device before changing simulator state.",
              409,
            );
          this.simulatorActions.set(device.id, args.action);
          this.store.lock(
            device.id,
            args.action === "launch"
              ? "Simulator launch in progress"
              : "Simulator shutdown in progress",
          );
          try {
            // Learn an existing emulator's AVD only from its exact live ADB transport.
            if (args.action === "launch") await this.checkSimulatorPreferences(device);
            const resolved = await this.adapters.prepareSimulator(device);
            const next = structuredClone(this.config.config);
            const connection = device.connection.type === "adb" && resolved.connection.type === "adb"
              ? { ...device.connection, ...(resolved.connection.avdName ? { avdName: device.connection.avdName || resolved.connection.avdName } : {}) }
              : resolved.connection;
            let configured = { ...device, connection };
            if (args.action === "launch" && !configured.captureSourceId) {
              let source = next.sources.find((s) => s.kind === "native" && s.deviceId === device.id);
              if (!source) {
                const base = `native-${device.id}`;
                let id = base, suffix = 2;
                while (next.sources.some((s) => s.id === id)) id = `${base}-${suffix++}`;
                source = { id, name: `${device.name} screen`, kind: "native", deviceId: device.id };
                next.sources.push(source);
              }
              configured = { ...configured, captureSourceId: source.id };
            }
            if (JSON.stringify(configured) !== JSON.stringify(device)) {
              next.devices = next.devices.map((d) => d.id === device.id ? configured : d);
              await this.config.save(next, this.config.revision, (next) =>
                this.validateChange(next, device.id),
              );
              device = this.device(device.id);
              this.invalidateInventory();
            }
            return device;
          } catch (error) {
            this.simulatorActions.delete(device.id);
            this.store.lock(device.id, null);
            throw error;
          }
        });
        return this.queue(device.id).run(async () => {
          try {
            const source = this.config.config.sources.find(
              (s) => s.id === device.captureSourceId,
            );
            if (args.action === "close" && source?.kind === "native")
              await this.capture.closeSource(source);
            const result = await this.adapters.simulator(device, args.action);
            if (args.action === "launch") {
              const launched = device.connection.type === "adb" && "serial" in result && result.serial
                ? { ...device, connection: { ...device.connection, serial: result.serial } } : device;
              await this.adapters.verifySimulatorMemoryProfile(launched, this.simulatorMemoryProfile);
            }
            // A manual close ends warm-pool ownership; a later manual boot is the user's.
            if (args.action === "close") this.store.dropWarmDevice(device.id);
            this.store.event({
              deviceId: device.id,
              owner: origin,
              action: `simulator-${args.action}`,
              detail:
                args.action === "launch"
                  ? "Launched simulator"
                  : "Closed simulator",
            });
            return { ...result, sourceId: device.captureSourceId };
          } finally {
            this.simulatorActions.delete(device.id);
            this.store.lock(device.id, null);
            if (this.healthPending) await this.healthPending.catch(() => {});
            this.invalidateInventory(device.id);
          }
        });
      }
      case "devices.cleanup": {
        const action: DeviceCleanupAction = args.action;
        await this.refresh();
        // Admit and lock the entire eligible selection before any adapter work.
        // A concurrent reservation or second cleanup cannot claim a later member.
        const targets = await this.global.run(async () => {
          if (this.changingConfig || this.shuttingDown)
            fail("configuration-changing", "Wait for the current configuration change.", 409);
          if (authorize && !await authorize())
            fail("unauthorized", "Machine access expired before cleanup could start.", 401);
          if (args.revision !== undefined && args.revision !== this.config.revision)
            fail("configuration-changed", "Configuration changed. Review the devices again before cleanup.", 409);
          return [...new Set<string>(args.ids)].map((id): DeviceConfig | DeviceCleanupResult => {
            try {
              const device = this.device(id);
              if (!supportsDeviceCleanup(device))
                fail("unsupported-cleanup", "Cleanup is only available for Apple simulators and Android emulators.");
              if (action === "slim" && device.connection.type !== "simulator")
                fail("unsupported-cleanup", "Slimming requires an Apple simulator.");
              const session = this.store.sessions().find((s) => s.deviceId === id && s.state !== "closed");
              if (session || this.deviceHasOpenGroup(id))
                fail("device-reserved", "Release this device and finish reservation cleanup before maintenance.", 409);
              if (this.store.lockReason(id) || this.simulatorActions.has(id))
                fail("device-locked", "This device is locked or already undergoing maintenance.", 409);
              this.simulatorActions.set(id, action);
              this.store.lock(id, simulatorProgress[action]);
              return structuredClone(device);
            } catch (error) {
              return { id, ok: false, error: (error as Error).message };
            }
          });
        });
        let active = 0;
        const waiting: (() => void)[] = [];
        const acquireSlot = () => new Promise<void>((resolve) => {
          if (active < 2) { active++; resolve(); }
          else waiting.push(resolve);
        });
        const releaseSlot = () => {
          const next = waiting.shift();
          if (next) next();
          else active--;
        };
        const clean = (target: DeviceConfig | DeviceCleanupResult): Promise<DeviceCleanupResult> => {
          if ("ok" in target) return Promise.resolve(target);
          return this.queue(target.id).run(async () => {
            await acquireSlot();
            try {
              return await this.cleanDevice(target, action, origin, authorize);
            } finally { releaseSlot(); }
          });
        };
        // Cold cleanup can boot a device. Limit simultaneous boots while keeping
        // every admitted target queued immediately, so service shutdown drains
        // the full selection before closing adapters or the store.
        return Promise.all(targets.map(clean));
      }
      case "devices.bulk":
        return Promise.all(
          [...new Set<string>(args.ids)].map((id) =>
            this.queue(id).run(async () => {
              try {
                const d = this.device(id);
                if (this.simulatorActions.has(id))
                  fail(
                    "device-busy",
                    "Wait for simulator maintenance to finish.",
                    409,
                  );
                if (
                  this.store
                    .sessions()
                    .some((s) => s.deviceId === id && s.state !== "closed")
                )
                  fail(
                    "device-reserved",
                    "Release this device before maintenance.",
                    409,
                  );
                if (this.deviceHasOpenGroup(id))
                  fail(
                    "device-reserved",
                    "Finish reservation group cleanup before changing maintenance state.",
                    409,
                  );
                // A maintenance lock is established synchronously before any restart awaits.
                if (args.action === "restart") {
                  const previous = this.store.lockReason(id);
                  this.store.lock(id, "Restart in progress");
                  try {
                    await this.checkSimulatorPreferences(d);
                    await this.adapters.restart(d);
                  } finally {
                    this.store.lock(id, previous || null);
                    this.invalidateInventory(id);
                  }
                } else
                  this.store.lock(
                    id,
                    args.action === "lock" ? args.reason : null,
                  );
                this.store.event({
                  deviceId: id,
                  owner: origin,
                  action: args.action,
                  detail: args.reason,
                });
                return { id, ok: true };
              } catch (e) {
                return { id, ok: false, error: (e as Error).message };
              }
            }),
          ),
        );
      case "pairing.start":
        return this.withLease(args, async (s) => {
          if (this.pairings.has(s.id))
            fail(
              "pairing-active",
              "This session already has a pairing request.",
            );
          const handle = await this.adapters.pair(this.device(s.deviceId));
          const timer = setTimeout(() => {
            this.pairings.delete(s.id);
            void stop(handle);
          }, 120000);
          this.pairings.set(s.id, { handle, timer });
          return { waitingForPin: true, expiresInSeconds: 120 };
        });
      case "pairing.finish":
        return this.withLease(args, async (s) => {
          const pairing = this.pairings.get(s.id);
          if (!pairing) fail("pairing-missing", "Start pairing again.");
          clearTimeout(pairing.timer);
          this.pairings.delete(s.id);
          pairing.handle.child.stdin.end(args.pin + "\n");
          const timeout = setTimeout(() => void stop(pairing.handle), 20000);
          try {
            const result = await pairing.handle.completed;
            if (result.code !== 0)
              fail(
                "pairing-failed",
                pairing.handle.log() || "Pairing failed.",
                502,
              );
            this.invalidateInventory(s.deviceId);
            return { paired: true };
          } finally {
            clearTimeout(timeout);
          }
        });
      case "remote.input":
        return this.withLease(args, (session) => {
          const hardware = args.key && phoneHardwareButtons(this.device(session.deviceId)).some((button) => button.key === args.key);
          if (!hardware) return this.remoteInput(session, args);
          return this.streams.withHardwareInput(session.id, async () => {
            // The gesture barrier may outlast a grant, aborted request or lease.
            if (authorize && !await authorize()) fail("unauthorized", "Machine access expired or was revoked before the hardware button could be sent.", 401);
            const current = this.store.validate(args.sessionId, args.leaseToken);
            return this.remoteInput(current, args);
          });
        });
      case "streams.open":
        return this.streams.open(args, authorize);
      case "streams.ping":
        return this.streams.ping(args, authorize);
      case "streams.close":
        return this.streams.closeStream(args);
      case "control.start":
      case "control.pointer":
      case "remote.gesture": {
        return this.withLease(args, async (session) => {
          const target = this.liveTarget({ deviceId: session.deviceId, control: true, ...args });
          const controller = await this.streams.script(session.id, target, authorize);
          if (operation === "control.pointer") controller.control.send({ type: "pointer", event: args.event });
          if (operation === "remote.gesture") controller.control.send({ type: "gesture", gesture: args.gesture });
          await controller.control.settled();
          target.validate();
          return { capabilities: controller.source.capabilities, width: controller.source.width, height: controller.source.height };
        });
      }
      case "control.stop":
        return this.withLease(args, async (session) => { await this.streams.stopScript(session.id); return { ok: true }; });
      case "remote.override": {
        const validate = () => {
          this.device(args.deviceId);
          const session = this.store.sessions().find((s) => s.id === args.sessionId);
          if (
            !session ||
            session.deviceId !== args.deviceId ||
            session.state !== "active" ||
            session.expiresAt <= Date.now()
          )
            fail(
              "stale-override",
              "This reservation changed or ended. Choose how to control the device again.",
              409,
            );
          if (this.store.lockReason(args.deviceId))
            fail("device-locked", "Device is locked for maintenance.", 409);
          return session;
        };
        validate();
        return this.queue(args.deviceId).run(async () => {
          const session = validate();
          const input = await this.remoteInput(session, args);
          this.store.event({
            deviceId: session.deviceId,
            sessionId: session.id,
            owner: args.owner,
            action: "control-override",
            detail: `Sent remote input without taking ${session.owner}'s reservation.`,
          });
          return input;
        });
      }
      case "captures.screenshot":
        return this.withLease(args, (s) =>
          this.screenshot(s, args.mode, args.clipboard, origin),
        );
      case "recordings.start":
        return this.withLease(args, (s) =>
          this.startRecording(s, args.mode, origin),
        );
      case "recordings.stop":
        return this.withLease(args, (s) => this.finishRecording(s.id));
      case "captures.openFolder":
        await this.refresh();
        return openCaptureFolder(this.config.folder);
      case "captures.storage":
        return this.library.run(() => captureStorage(this.store.artifacts()));
      case "captures.edit":
        return this.library.run(async () => {
          const a = this.store.artifact(args.id);
          if (["recording", "finalizing"].includes(a.status))
            fail("capture-busy", "Wait for capture completion.");
          if (a.purgedAt)
            fail("capture-purged", "Capture files were permanently deleted.");
          a.name = args.name;
          a.tags = [...new Set<string>(args.tags)];
          let manifest: Record<string, unknown>;
          try {
            manifest = JSON.parse(await readFile(a.logPath, "utf8"));
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
            manifest = { schemaVersion: 1, inputs: [] };
          }
          await atomicWrite(
            a.logPath,
            JSON.stringify(
              { ...manifest, artifact: a, updatedAt: Date.now() },
              null,
              2,
            ) + "\n",
          );
          this.store.putArtifact(a);
          return a;
        });
      case "captures.purge":
        return this.library.run(async () => {
          const artifacts = args.ids.map((id: string) =>
            this.store.artifact(id),
          ) as Artifact[];
          if (
            artifacts.some(
              (a) =>
                !a.deletedAt || ["recording", "finalizing"].includes(a.status),
            )
          )
            fail(
              "capture-busy",
              "Only trashed, stopped captures can be permanently deleted.",
            );
          for (const a of artifacts) {
            for (const file of new Set(
              [
                a.path,
                a.cleanPath,
                a.logPath,
                ...[a.path, a.cleanPath]
                  .filter(Boolean)
                  .map((p) =>
                    path.join(
                      path.dirname(p!),
                      "annotation-" + path.basename(p!) + ".ass",
                    ),
                  ),
              ].filter(Boolean) as string[],
            ))
              await rm(file, { force: true });
            a.purgedAt = Date.now();
            this.store.putArtifact(a);
          }
          return artifacts;
        });
      case "captures.remove":
      case "captures.restore":
        return this.library.run(async () => {
          const artifacts = args.ids.map((id: string) =>
            this.store.artifact(id),
          ) as Artifact[];
          if (artifacts.some((a) => a.purgedAt))
            fail(
              "capture-purged",
              "Permanently deleted files cannot be restored.",
            );
          if (
            artifacts.some((a) =>
              ["recording", "finalizing"].includes(a.status),
            )
          )
            fail("capture-busy", "Stop selected recordings first.");
          return this.store.transaction(() =>
            artifacts.map((a) => {
              a.deletedAt =
                operation === "captures.remove" ? Date.now() : undefined;
              this.store.putArtifact(a);
              return a;
            }),
          );
        });
    }
  }
  private async remoteInput(
    session: Session,
    args: Parameters<Adapters["input"]>[1],
  ) {
    const modes =
      Number(args.key !== undefined) +
      Number(args.text !== undefined) +
      Number(args.x !== undefined || args.y !== undefined);
    if (modes !== 1 || (args.x !== undefined) !== (args.y !== undefined))
      fail(
        "invalid-input",
        "Supply exactly one key, text, or complete x/y tap.",
      );
    const at = Date.now(),
      mono = performance.now(),
      job = this.jobs.get(session.id);
    const device = this.device(session.deviceId);
    await this.adapters.forDevice(device).input(args).catch((error) => {
      const action = args.key ?? (args.text !== undefined ? "text" : "tap");
      rethrowSimulatorTimeout(error, device, `Remote input (${action})`);
    });
    const key =
      args.key ||
      (args.text !== undefined
        ? `Text: ${args.text}`
        : `Tap ${args.x}, ${args.y}`);
    const inputValue = {
      at,
      sessionId: session.id,
      deviceId: session.deviceId,
      key,
      recordingId: job && !job.finishing ? job.artifact.id : null,
      elapsedMs:
        job && !job.finishing
          ? Math.max(0, Math.round(mono - job.handle.startedMono))
          : null,
    };
    return this.config.config.settings.logging &&
      (!job || job.artifact.logging !== false)
      ? this.store.input(inputValue)
      : { ...inputValue, id: 0 };
  }
  private withLease<T>(
    args: { sessionId: string; leaseToken: string },
    fn: (s: Session) => Promise<T>,
  ): Promise<T> {
    const s = this.store.validate(args.sessionId, args.leaseToken);
    return this.queue(s.deviceId).run(async () => {
      const current = this.store.validate(args.sessionId, args.leaseToken);
      return fn(current);
    });
  }
  private liveTarget(args: Pick<StreamOpen, "deviceId" | "sourceId" | "control" | "sessionId" | "leaseToken">): LiveTarget {
    const device = args.deviceId ? this.device(args.deviceId) : this.config.config.devices.find((d) => d.captureSourceId === args.sourceId) || null;
    const source = this.config.config.sources.find((s) => s.id === (args.sourceId || device?.captureSourceId));
    if (args.sourceId && !source) fail("source-missing", "Capture source is no longer configured.", 404);
    if (!device && !source) fail("source-missing", "Select a configured device or capture source.", 404);
    const deviceIdentity = JSON.stringify(device);
    const sourceIdentity = JSON.stringify(source);
    const toolIdentity = JSON.stringify(this.config.config.tools);
    const validate = () => {
      if (this.shuttingDown || this.changingConfig) fail("configuration-changing", "Device configuration is changing. Reconnect the viewer.", 409);
      if (JSON.stringify(this.config.config.tools) !== toolIdentity) fail("configuration-changing", "Capture tools changed. Reconnect the viewer.", 409);
      if (device) {
        if (JSON.stringify(this.device(device.id)) !== deviceIdentity) fail("identity-mismatch", "The device configuration changed. Reconnect the viewer.", 409);
        if (this.store.lockReason(device.id)) fail("device-locked", "Device is locked for maintenance.", 409);
        if (this.store.sessions().some((s) => s.deviceId === device.id && s.state === "closing")) fail("session-closing", "The device session is being released.", 409);
      }
      if (source && JSON.stringify(this.config.config.sources.find((s) => s.id === source.id)) !== sourceIdentity)
        fail("source-changed", "The capture source changed. Reconnect the viewer.", 409);
      if (args.control) {
        if (!device || !args.sessionId || !args.leaseToken) fail("lease-required", "Start a control session first.", 403);
        const session = this.store.validate(args.sessionId, args.leaseToken);
        if (session.deviceId !== device.id) fail("lease-mismatch", "This reservation belongs to another device.", 403);
      }
    };
    validate();
    return { device, source, validate };
  }
  async preview(
    deviceId: string,
    interval = this.config.config.settings.previewIntervalMs,
  ) {
    const d = this.device(deviceId);
    return this.queue(d.id).run(async () => {
      if (this.changingConfig)
        fail(
          "configuration-changing",
          "Capture configuration is being updated.",
          409,
        );
      if (this.store.lockReason(d.id))
        fail("device-locked", "Device is locked for maintenance.", 409);
      if (
        this.store
          .sessions()
          .some((s) => s.deviceId === d.id && s.state === "closing")
      )
        fail("session-closing", "Capture source is being released.", 409);
      const source = this.config.config.sources.find(
        (s) => s.id === d.captureSourceId,
      );
      if (!source) fail("source-missing", "No capture input configured.", 404);
      return this.capture.preview(d, source, interval);
    });
  }
  async previewSource(sourceId: string) {
    const source = this.config.config.sources.find((s) => s.id === sourceId);
    if (!source || source.kind !== "usb")
      fail(
        "source-missing",
        "Register this USB capture card before viewing it.",
        404,
      );
    const device = this.config.config.devices.find(
      (d) => d.captureSourceId === source.id,
    );
    // Bound cards keep the same maintenance and release rules as device previews.
    if (device) return this.preview(device.id, 100);
    return this.queue(`source:${source.id}`).run(async () => {
      if (this.changingConfig || this.shuttingDown)
        fail(
          "configuration-changing",
          "Capture configuration is being updated.",
          409,
        );
      if (this.config.config.sources.find((s) => s.id === sourceId) !== source)
        fail(
          "configuration-changing",
          "Capture configuration changed. Retry this feed.",
          409,
        );
      return this.capture.preview(null, source, 100);
    });
  }
  async captureCardThumbnail(sourceId: string) {
    const resolve = () => {
      if (this.changingConfig || this.shuttingDown)
        fail("configuration-changing", "Capture configuration is being updated.", 409);
      const card = this.adapters.cachedCaptureCards(this.config.config.sources).sources.find((source) => source.id === sourceId);
      if (!card?.uniqueId || card.kind !== "usb" || this.config.config.ignoredCaptureCardIds.includes(card.uniqueId))
        fail("source-missing", "This capture card is no longer available. Refresh Capture Cards.", 404);
      if (card.status !== "connected")
        fail("source-missing", "Connect this capture card and refresh Capture Cards to preview it.", 404);
      const device = this.config.config.devices.find((item) => item.captureSourceId === card.id) ?? null;
      if (device && this.store.lockReason(device.id))
        fail("device-locked", "Device is locked for maintenance.", 409);
      if (device && this.store.sessions().some((session) => session.deviceId === device.id && session.state === "closing"))
        fail("session-closing", "Capture source is being released.", 409);
      const source: SourceConfig = { id: card.id, name: card.name, kind: "usb", uniqueId: card.uniqueId };
      return { source, device, key: JSON.stringify([this.config.revision, source, device]) };
    };
    const target = resolve();
    const validate = () => {
      const current = resolve();
      if (current.key !== target.key)
        fail("source-changed", "This capture card changed while its preview was loading. Try again.", 409);
    };
    const data = await this.captureCardThumbnails.get(target.key, () =>
      this.queue(target.device?.id ?? `source:${target.source.id}`).run(async () => {
        validate();
        // Share active capture work, but close a worker opened only for this still.
        const image = await this.capture.preview(target.device, target.source, 30_000, true);
        validate();
        return image;
      }),
    );
    validate();
    return data;
  }
  private artifact(
    s: Session,
    kind: Artifact["kind"],
    mode: Artifact["mode"],
    origin: Artifact["origin"],
  ): Artifact {
    const id = randomUUID(),
      now = new Date(),
      d = this.device(s.deviceId);
    const safe = (v: string) =>
      v.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 120);
    const name = safe(
      this.config.config.settings.naming
        .replaceAll("{device}", d.name)
        .replaceAll("{date}", now.toISOString().slice(0, 10))
        .replaceAll(
          "{time}",
          now.toISOString().slice(11, 23).replaceAll(":", "-"),
        ),
    );
    const file = path.join(
      this.config.folder,
      `${name}-${id.slice(0, 8)}.${kind === "recording" ? "mp4" : "png"}`,
    );
    return {
      id,
      deviceId: d.id,
      sessionId: s.id,
      owner: s.owner,
      sourceId: this.source(s).id,
      name,
      path: file,
      logPath: `${file}.json`,
      logging: this.config.config.settings.logging,
      kind,
      mode,
      tags: [],
      createdAt: Date.now(),
      duration: 0,
      bytes: 0,
      status: "recording",
      origin,
    };
  }
  private async manifest(a: Artifact) {
    await atomicWrite(
      a.logPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          artifact: a,
          inputs:
            a.logging !== false
              ? this.store
                  .inputs(a.sessionId)
                  .filter(
                    (i) => a.kind === "screenshot" || i.recordingId === a.id,
                  )
              : [],
          timeOrigin:
            "Milliseconds from recorder readiness; input timestamp is dispatch time.",
          writtenAt: Date.now(),
        },
        null,
        2,
      ) + "\n",
    );
  }
  private async screenshot(
    s: Session,
    mode: Artifact["mode"] | undefined,
    clipboard: boolean | undefined,
    origin: Artifact["origin"],
  ) {
    const a = this.artifact(
      s,
      "screenshot",
      mode || this.config.config.settings.captureMode,
      origin,
    );
    this.store.putArtifact(a);
    try {
      const device = this.device(s.deviceId);
      a.bytes = await this.capture.screenshot(device, this.source(s), a.path)
        .catch((error) => rethrowSimulatorTimeout(error, device, "Screenshot"));
      if (a.mode === "annotated") {
        a.cleanPath = a.path;
        a.path = a.path.replace(/\.png$/, "-annotated.png");
        await this.capture.annotate(
          a.cleanPath,
          a.path,
          a.logging === false ? [] : this.store.inputs(s.id).slice(-1),
          this.device(s.deviceId).name,
          s.id,
          "screenshot",
        );
        a.bytes = (await stat(a.path)).size;
      }
      a.status = "completed";
      this.store.putArtifact(a);
      await this.manifest(a);
      this.store.event({
        deviceId: s.deviceId,
        sessionId: s.id,
        owner: s.owner,
        action: "screenshot",
        detail: a.name,
      });
    } catch (e) {
      a.status = "failed";
      a.error = (e as Error).message;
      this.store.putArtifact(a);
      await this.manifest(a).catch(() => {});
      throw e;
    }
    if (clipboard ?? this.config.config.settings.clipboard) {
      try {
        await this.capture.clipboard(a.path);
      } catch (e) {
        return { ...a, clipboardError: (e as Error).message };
      }
    }
    return a;
  }
  private async startRecording(
    s: Session,
    mode: Artifact["mode"] | undefined,
    origin: Artifact["origin"],
  ) {
    if (this.jobs.has(s.id))
      fail("already-recording", "This session already has a recording.", 409);
    const a = this.artifact(
      s,
      "recording",
      mode || this.config.config.settings.captureMode,
      origin,
    );
    this.store.putArtifact(a);
    try {
      const d = this.device(s.deviceId),
        source = this.source(s);
      await this.manifest(a);
      const handle = await this.capture.startRecording(
        a.id,
        d,
        source,
        a.path,
        this.config.config.settings.maxRecordingMinutes,
        (worker) =>
          this.store.worker(a.id, {
            ...worker,
            path: a.path,
            device: worker.device || d,
          }),
      );
      a.createdAt = handle.startedAt;
      this.store.worker(a.id, {
        pid: handle.pid,
        path: a.path,
        device: handle.device || d,
        remotePid: handle.remotePid,
        remotePath: handle.remotePath,
        localPath: handle.localPath,
      });
      const limit = Math.min(
        this.config.config.settings.maxRecordingMinutes * 60000,
        d.connection.type === "adb" && source.kind === "native"
          ? 175000
          : Infinity,
      );
      const timer = setTimeout(() => {
        void this.queue(d.id)
          .run(() =>
            this.finishRecording(s.id, undefined, "Recording duration limit"),
          )
          .catch((e) => this.diagnostics.push(String(e)));
      }, limit);
      const job: Job = { artifact: a, handle, timer };
      this.jobs.set(s.id, job);
      this.store.putArtifact(a);
      await this.manifest(a);
      void handle.ended.then((error) => {
        if (error && !job.finishing) {
          const current = this.store.session(s.id);
          if (current.groupId) {
            void this.closeReservationGroup(current.groupId, error).catch((e) =>
              this.diagnostics.push(String(e)),
            );
          } else {
            if (current.state === "active") {
              current.state = "closing";
              current.closeReason = error;
              this.store.putSession(current);
            }
            void this.closeSession(s.id, error, true).catch((e) =>
              this.diagnostics.push(String(e)),
            );
          }
        }
      });
      this.store.event({
        deviceId: s.deviceId,
        sessionId: s.id,
        owner: s.owner,
        action: "recording-started",
        detail: a.name,
      });
      return { ...a, maxDurationSeconds: limit / 1000 };
    } catch (e) {
      a.status = "failed";
      a.error = (e as Error).message;
      this.store.putArtifact(a);
      await this.manifest(a).catch(() => {});
      throw e;
    }
  }
  private async finishRecording(
    sessionId: string,
    interruption?: string,
    detail = "Recording stopped",
  ): Promise<Artifact | null> {
    const job = this.jobs.get(sessionId);
    if (!job)
      return (
        this.store
          .artifacts()
          .find((a) => a.sessionId === sessionId && a.kind === "recording") ||
        null
      );
    if (job.finishing) return job.finishing;
    clearTimeout(job.timer);
    job.finishing = (async () => {
      const a = job.artifact;
      a.status = "finalizing";
      this.store.putArtifact(a);
      try {
        const result = await job.handle.stop();
        a.duration = result.duration;
        a.bytes = result.bytes;
        a.error = interruption || result.interruption;
        a.status = a.error ? "interrupted" : "completed";
        if (a.mode === "annotated" && !a.error) {
          a.cleanPath = a.path;
          a.path = a.path.replace(/\.mp4$/, "-annotated.mp4");
          await this.capture.annotate(
            a.cleanPath,
            a.path,
            a.logging === false
              ? []
              : this.store
                  .inputs(sessionId)
                  .filter((i) => i.recordingId === a.id),
            this.device(a.deviceId).name,
            sessionId,
            "recording",
          );
          a.bytes = (await stat(a.path)).size;
        }
      } catch (e) {
        a.status = "interrupted";
        a.error = (e as Error).message;
      }
      this.store.putArtifact(a);
      await this.manifest(a).catch((e) => {
        a.error = `${a.error || ""} Manifest: ${e.message}`;
        this.store.putArtifact(a);
      });
      if (a.status === "completed") this.store.clearWorker(a.id);
      this.jobs.delete(sessionId);
      if (a.status !== "completed" && !this.closing.has(sessionId)) {
        const session = this.store.session(sessionId);
        const reason = a.error || "Recorder interrupted";
        if (session.groupId)
          void this.closeReservationGroup(session.groupId, reason).catch((e) =>
            this.diagnostics.push(String(e)),
          );
        else
          void this.closeSession(sessionId, reason, true).catch((e) =>
            this.diagnostics.push(String(e)),
          );
      }
      this.store.event({
        deviceId: a.deviceId,
        sessionId,
        owner: a.owner,
        action:
          a.status === "completed" ? "recording-completed" : "capture-failed",
        detail: a.error || detail,
        durationMs: a.duration * 1000,
      });
      return a;
    })();
    return job.finishing;
  }
  private closeReservationGroup(
    id: string,
    reason: string,
  ): Promise<ReservationGroup> {
    const prior = this.groupClosing.get(id);
    if (prior) return prior;
    const lockReason = `Reservation group ${id} cleanup`;
    const closing = this.global
      .run(async () => {
        const group = this.store.group(id);
        if (group.state === "closed") return group;
        // Only a group that became ready hands its cold-started devices to the
        // warm pool; a failed or cancelled preparation restores them. The
        // warm records commit with the closing state, so a crash retry
        // shuts down exactly the members that were not kept warm.
        const keepWarm = group.state === "active" && this.warmPool().enabled;
        this.store.transaction(() => {
          group.state = "closing";
          group.closeReason = reason;
          this.store.putGroup(group);
          // Keep every member unavailable through the gap between session
          // close and simulator restoration. A successor can reserve only
          // after cold-started devices are shut down or recorded as warm.
          for (const member of group.members) {
            this.store.lock(member.deviceId, lockReason);
            if (keepWarm && member.startedByGroup)
              this.store.putWarmDevice({
                deviceId: member.deviceId,
                ...(member.simulatorLaunch ? { simulatorLaunch: member.simulatorLaunch } : {}),
                lastUsedAt: Date.now(),
              });
          }
        });
        return group;
      })
      .then(async (group) => {
        if (group.state === "closed") return group;
        try {
          await Promise.all(
            group.members.map((member) =>
              this.closeSession(member.sessionId, reason),
            ),
          );
          await Promise.all(
            this.store
              .group(group.id)
              .members
              .filter((member) => member.startedByGroup && !this.store.warmDevice(member.deviceId))
              .map((member) => {
                this.simulatorActions.set(member.deviceId, "close");
                return this.queue(member.deviceId).run(async () => {
                  try {
                    const device = this.device(member.deviceId);
                    await this.adapters.simulator(
                      device,
                      "close",
                      undefined,
                      member.simulatorLaunch,
                    );
                    this.store.event({
                      deviceId: member.deviceId,
                      sessionId: member.sessionId,
                      owner: group.owner,
                      action: "simulator-close",
                      detail: `Restored after reservation group ${group.id}`,
                    });
                  } finally {
                    this.simulatorActions.delete(member.deviceId);
                    this.invalidateInventory(member.deviceId);
                  }
                });
              }),
          );
          const completed = this.store.group(group.id);
          completed.state = "closed";
          completed.endedAt = Date.now();
          completed.closeReason = reason;
          for (const member of completed.members)
            this.store.touchWarmDevice(member.deviceId);
          // Lock removal and the durable closed state commit together. A
          // crash can therefore leave either a recoverable closing group or a
          // fully closed/unlocked group, never a closed group with stale locks.
          this.store.finalizeGroup(completed, lockReason);
          this.store.event({
            deviceId: "",
            owner: group.owner,
            action: "reservation-group-released",
            detail: `${group.id}: ${reason}`,
          });
          void this.reapWarmPool();
          return completed;
        } catch (error) {
          const current = this.store.group(group.id);
          current.state = "closing";
          current.closeReason = `Cleanup required: ${(error as Error).message}`;
          this.store.putGroup(current);
          throw error;
        }
      })
      .finally(() => this.groupClosing.delete(id));
    this.groupClosing.set(id, closing);
    return closing;
  }
  closeSession(
    id: string,
    reason: string,
    interrupted = false,
  ): Promise<Session> {
    const prior = this.closing.get(id);
    if (prior) return prior;
    const s = this.store.session(id);
    if (s.state === "closed") return Promise.resolve(s);
    // Invalidate credentials immediately, before waiting for queued I/O or recorder finalization.
    s.state = "closing";
    s.closeReason = reason;
    this.store.putSession(s);
    const stopInput = this.streams.closeSession(s.id);
    const closing = this.queue(s.deviceId)
      .run(async () => {
        try { await stopInput; }
        finally {
          await this.finishRecording(
            s.id,
            interrupted || reason.startsWith("Service") ? reason : undefined,
          );
        }
        await this.interactions.get(s.id)?.close();
        for (const owned of this.store.ownedInteractions().filter((value) => value.sessionId === s.id)) {
          await this.adapters.closeOwnedWda(owned.device, owned.wdaSessionId);
          this.store.clearOwnedInteraction(s.id);
        }
        this.interactions.delete(s.id);
        for (const worker of this.store
          .workers()
          .filter((w) => this.store.artifact(w.id).sessionId === s.id))
          await this.cleanWorker(worker);
        const pairing = this.pairings.get(s.id);
        if (pairing) {
          clearTimeout(pairing.timer);
          this.pairings.delete(s.id);
          await stop(pairing.handle);
        }
        if (s.sourceId) await this.capture.closeSource(this.source(s));
        try {
          await this.removeReservationApps(s);
          this.appCleanupRetry.delete(s.id);
          this.appCleanupFailures.delete(s.id);
          this.appCleanupRecoveryAt.delete(s.id);
        } catch (error) {
          const failures = (this.appCleanupFailures.get(s.id) ?? 0) + 1;
          this.appCleanupFailures.set(s.id, failures);
          let finalError: unknown = error;
          if (failures >= 2) {
            try {
              if (await this.recoverStuckAppCleanup(s)) {
                await this.removeReservationApps(s);
                this.appCleanupRetry.delete(s.id);
                this.appCleanupFailures.delete(s.id);
                this.appCleanupRecoveryAt.delete(s.id);
                finalError = undefined;
              }
            } catch (retryError) {
              finalError = retryError;
            }
          }
          if (finalError !== undefined) {
            this.appCleanupRetry.set(s.id, Date.now() + 60_000);
            this.store.event({ deviceId: s.deviceId, sessionId: s.id, owner: s.owner,
              action: "reservation-app-cleanup-failed", detail: (finalError as Error).message });
            throw finalError;
          }
        }
        s.state = "closed";
        s.endedAt = Date.now();
        this.store.putSession(s);
        this.store.touchWarmDevice(s.deviceId, s.endedAt);
        this.store.event({
          deviceId: s.deviceId,
          sessionId: s.id,
          owner: s.owner,
          action: "released",
          detail: reason,
          durationMs: s.endedAt - s.createdAt,
        });
        return s;
      })
      .finally(() => this.closing.delete(id));
    this.closing.set(id, closing);
    return closing;
  }
  async expire() {
    const now = Date.now();
    await Promise.all([
      ...this.store
        .groups()
        .filter(
          (group) =>
            group.state !== "closed" &&
            (group.expiresAt <= now || group.state === "closing") &&
            group.members.every(member => (this.appCleanupRetry.get(member.sessionId) ?? 0) <= now),
        )
        .map((group) =>
          this.closeReservationGroup(group.id, "Reservation group expired"),
        ),
      ...this.store
        .sessions()
        .filter(
          (session) =>
            !session.groupId && !session.healthProbe &&
            ((session.state === "active" && session.expiresAt <= now) ||
             (session.state === "closing" && this.store.reservationApps(session.id) && (this.appCleanupRetry.get(session.id) ?? 0) <= now)),
        )
        .map((session) => this.closeSession(session.id, "Reservation expired")),
    ]);
  }
  private async cleanWorker(worker: any) {
    if (
      worker.remotePath &&
      worker.device?.connection.type === "adb" &&
      worker.device.connection.avdName
    )
      worker.device = await this.adapters.verifyIdentity(worker.device);
    const needle = worker.remotePath || worker.localPath || worker.path;
    if (
      worker.remotePath &&
      !worker.remotePid &&
      worker.device?.connection.type === "adb"
    ) {
      const listed = await run(this.adapters.tool("adb"), [
        ...this.adapters.adb(worker.device),
        "shell",
        "ps",
        "-A",
        "-o",
        "PID,ARGS",
      ]);
      for (const line of listed.stdout.toString().split("\n")) {
        const match =
          /^\s*(\d+)\s+(?:\/system\/bin\/)?screenrecord\s+(.+)$/.exec(line);
        if (match && match[2].split(/\s+/).includes(worker.remotePath))
          worker.remotePid = match[1];
      }
    }
    if (
      worker.remotePid &&
      worker.remotePath &&
      worker.device?.connection.type === "adb"
    ) {
      // Offline ADB cannot establish that its recorder stopped. Keep the reservation closing.
      await run(this.adapters.tool("adb"), [
        ...this.adapters.adb(worker.device),
        "get-state",
      ]);
      const listing = await run(this.adapters.tool("adb"), [
        ...this.adapters.adb(worker.device),
        "shell",
        "sh",
        "-c",
        `"if [ -r /proc/${worker.remotePid}/cmdline ]; then cat /proc/${worker.remotePid}/cmdline; fi"`,
      ]);
      const command = listing.stdout.toString().split("\0");
      if (
        command[0]?.endsWith("screenrecord") &&
        command.includes(worker.remotePath)
      ) {
        await run(this.adapters.tool("adb"), [
          ...this.adapters.adb(worker.device),
          "shell",
          "kill",
          "-2",
          worker.remotePid,
        ]);
        let alive = true;
        for (let n = 0; n < 50; n++) {
          const result = await run(this.adapters.tool("adb"), [
            ...this.adapters.adb(worker.device),
            "shell",
            "sh",
            "-c",
            `"if [ -r /proc/${worker.remotePid}/cmdline ]; then cat /proc/${worker.remotePid}/cmdline; fi"`,
          ]);
          if (
            !result.stdout.toString().split("\0").includes(worker.remotePath)
          ) {
            alive = false;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        if (alive)
          fail(
            "cleanup-required",
            "The owned Android recorder has not stopped. Keep the device connected and retry release.",
            409,
          );
      }
    }
    if (worker.pid) {
      const command = await run("/bin/ps", [
        "-p",
        String(worker.pid),
        "-o",
        "command=",
      ]).catch(() => null);
      if (command?.stdout.toString().includes(needle)) {
        process.kill(worker.pid, "SIGINT");
        for (let n = 0; n < 80; n++) {
          const current = await run("/bin/ps", [
            "-p",
            String(worker.pid),
            "-o",
            "command=",
          ]).catch(() => null);
          if (!current?.stdout.toString().includes(needle)) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const still = await run("/bin/ps", [
          "-p",
          String(worker.pid),
          "-o",
          "command=",
        ]).catch(() => null);
        if (still?.stdout.toString().includes(needle)) {
          process.kill(worker.pid, "SIGKILL");
          await new Promise((r) => setTimeout(r, 100));
          const remaining = await run("/bin/ps", [
            "-p",
            String(worker.pid),
            "-o",
            "command=",
          ]).catch(() => null);
          if (remaining?.stdout.toString().includes(needle))
            fail(
              "cleanup-required",
              "Owned recorder is still exiting. Retry release.",
              409,
            );
        }
      }
    }
    if (worker.localPath && worker.device?.connection.type === "simulator") {
      try {
        await copyFile(worker.localPath, worker.path, constants.COPYFILE_EXCL);
      } catch (error) {
        if (!["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code || "")) throw error;
      }
      await rm(worker.localPath, { force: true });
      await rmdir(path.dirname(worker.localPath)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    this.store.clearWorker(worker.id);
  }
  /** One warm-pool pass: drop records of stopped devices and shut down idle
   * ones by the idle, pool-limit and memory-pressure rules. Never throws. */
  reapWarmPool(): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    this.reaping ??= this.reapWarmPoolOnce()
      .catch((error) => this.maintenanceDiagnostic(`Warm pool: ${(error as Error).message}`))
      .finally(() => { this.reaping = undefined; });
    return this.reaping;
  }
  private async cleanDevice(target: DeviceConfig, action: DeviceCleanupAction, owner: string, authorize?: LiveAuthorization): Promise<DeviceCleanupResult> {
    try {
      if (authorize && !await authorize())
        fail("unauthorized", "Machine access expired before this device's cleanup started.", 401);
      await this.streams.closeDevice(target.id);
      const source = this.config.config.sources.find((s) => s.id === target.captureSourceId);
      if (source?.kind === "native") await this.capture.closeSource(source);
      // Reset may stop the device before a later erase step fails.
      // A subsequent manual boot must not inherit old pool ownership.
      if (action === "reset") this.store.dropWarmDevice(target.id);
      if (action !== "reset") await this.checkSimulatorPreferences(target);
      const result = await this.adapters.cleanupDevice(target, action);
      if (action === "uninstall-apps" || action === "reset") this.store.setVirtualAppBaseline(deviceIdentity(target), []);
      if (result.state === "shutdown") this.store.dropWarmDevice(target.id);
      this.store.event({
        deviceId: target.id, owner, action: `cleanup-${action}`,
        detail: action === "slim" ? "Applied and verified simslim profile"
          : action === "reset" ? "Reset device" : `Uninstalled ${result.removedApps ?? 0} user apps`,
      });
      return { id: target.id, ok: true, ...result };
    } catch (error) {
      const message = (error as Error).message;
      this.store.event({ deviceId: target.id, owner, action: `cleanup-${action}-failed`, detail: message });
      return { id: target.id, ok: false, error: message };
    } finally {
      this.simulatorActions.delete(target.id);
      this.store.lock(target.id, null);
      if (this.healthPending) await this.healthPending.catch(() => {});
      this.invalidateInventory(target.id);
    }
  }
  private checkFleetHealth() {
    this.fleetHealthWork ??= this.scanFleetHealth().finally(() => { this.fleetHealthWork = undefined; });
    return this.fleetHealthWork;
  }

  private async scanFleetHealth() {
    await this.refresh();
    for (const device of this.config.config.devices) {
      if (this.shuttingDown || this.maintenance.updating || this.config.error) return;
      const identity = deviceIdentity(device);
      const previous = this.fleetHealth.get(identity);
      const now = Date.now();
      // Concurrent callers share a scan. Repeated CLI reads cannot accelerate the recovery threshold.
      if (previous && now - previous.checkedAt < 45_000) continue;
      const busy = (ownLease?: string) => this.simulatorActions.has(device.id) || Boolean(this.store.lockReason(device.id)) ||
        this.deviceHasOpenGroup(device.id) || this.streams.viewing(device.id) || this.store.hasPendingCapture(device.id) ||
        this.store.sessions().some(session => session.deviceId === device.id && session.id !== ownLease && session.state !== "closed");
      let lease: string | undefined;
      let state = "busy", detail = "Reserved or in maintenance", failures = 0, lastRestart = previous?.lastRestart;
      try {
        if (device.connection.type === "roku") {
          lease = await this.global.run(async () => {
            if (busy() || this.shuttingDown || this.maintenance.updating) return;
            return this.store.reserve(device.id, null, null, "Fleet health", "Read Roku health", 1, Infinity, true).session.id;
          });
        }
        if ((device.connection.type === "roku" ? lease : !this.store.lockReason(device.id)) && !this.shuttingDown) {
          const warmLaunch = this.store.warmDevice(device.id)?.simulatorLaunch;
          const owned = isAndroidEmulator(device)
            ? await this.adapters.ownedAndroidLaunch(device, warmLaunch)
            : warmLaunch;
          const probe = await this.adapters.fleetProbe(device, owned);
          state = probe.state;
          detail = probe.detail;
          failures = ["unresponsive", "offline"].includes(state) ? (previous?.state === state ? previous.failures + 1 : 1) : 0;
          if (state === "unresponsive" && probe.restartable && failures >= 3 &&
              this.config.config.settings.fleetHealthChecks && (!lastRestart || now - lastRestart >= 30 * 60_000)) {
            await this.queue(device.id).run(async () => {
              const claimed = await this.global.run(async () => {
                if (this.shuttingDown || this.changingConfig || this.maintenance.updating || busy(lease) ||
                    !this.config.config.settings.fleetHealthChecks || deviceIdentity(this.device(device.id)) !== identity) return false;
                this.simulatorActions.set(device.id, "restart");
                this.store.lock(device.id, "Fleet health restart");
                this.maintenance.active++;
                return true;
              });
              if (!claimed) return;
              try {
                const currentWarm = this.store.warmDevice(device.id)?.simulatorLaunch;
                const ownership = isAndroidEmulator(device)
                  ? await this.adapters.ownedAndroidLaunch(device, currentWarm)
                  : currentWarm;
                const confirm = await this.adapters.fleetProbe(device, ownership);
                if (confirm.state !== "unresponsive" || !confirm.restartable) {
                  state = confirm.state; detail = confirm.detail; failures = 0; return;
                }
                lastRestart = Date.now();
                if (ownership) {
                  await this.adapters.simulator(device, "close", undefined, ownership);
                  this.store.dropWarmDevice(device.id);
                  await this.adapters.simulator(device, "launch", async simulatorLaunch => {
                    this.store.putWarmDevice({ deviceId: device.id, simulatorLaunch, lastUsedAt: Date.now() });
                  });
                } else await this.adapters.restart(device);
                state = "restarting"; detail = "Restart requested after three failed health checks"; failures = 0;
              } finally {
                this.maintenance.active--;
                this.simulatorActions.delete(device.id);
                this.store.lock(device.id, null);
                this.invalidateInventory(device.id);
              }
            });
          }
        }
      } catch (error) {
        state = "error"; detail = (error as Error).message;
      } finally {
        if (lease) this.store.endHealthProbe(lease);
      }
      this.fleetHealth.set(identity, { deviceId: device.id, name: device.name, checkedAt: Date.now(), state, detail, failures, lastRestart });
      if (previous?.state !== state && state !== "busy")
        this.store.event({ deviceId: device.id, owner: "Fleet health", action: "fleet-health", detail: `${state}: ${detail}` });
    }
  }

  private scheduledDevices() {
    return this.config.config.devices.filter(canLaunchSimulator);
  }
  private syncDailyAppCleanup() {
    const ids = this.config.config.settings.dailySimulatorAppCleanup ? this.scheduledDevices().map(deviceIdentity) : [];
    this.store.syncDailyAppCleanup(ids, dailyCleanupCycle(Date.now()));
  }
  runDailyAppCleanup(now = Date.now()): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    this.dailyCleanup ??= this.runDailyAppCleanupOnce(dailyCleanupCycle(now))
      .catch((error) => this.maintenanceDiagnostic(`Daily cleanup: ${(error as Error).message}`))
      .finally(() => { this.dailyCleanup = undefined; });
    return this.dailyCleanup;
  }
  private async runDailyAppCleanupOnce(cycle: number) {
    await this.refresh();
    if (!this.config.config.settings.dailySimulatorAppCleanup || this.config.error) return;
    for (const identity of this.store.dueAppCleanups(cycle)) {
      await this.refresh();
      const device = await this.global.run(async () => {
        if (this.shuttingDown || this.changingConfig || this.config.error || !this.config.config.settings.dailySimulatorAppCleanup ||
            this.maintenance.updating || this.maintenance.active) return;
        const target = this.scheduledDevices().find((device) => deviceIdentity(device) === identity);
        if (!target || this.virtualDeviceBusy(target.id)) return;
        if (this.store.hasPendingCapture(target.id)) return;
        if (!this.store.claimDailyAppCleanup(identity, target.id, cycle, dailyCleanupLock)) return;
        this.simulatorActions.set(target.id, "uninstall-apps");
        this.maintenance.active++;
        return target;
      });
      if (!device) continue;
      try {
        await this.queue(device.id).run(() => this.cleanDevice(device, "uninstall-apps", "Daily cleanup"));
      } finally {
        this.maintenance.active--;
        this.store.finishDailyAppCleanup(device.id);
      }
    }
  }
  private virtualDeviceBusy(id: string) {
    return this.simulatorActions.has(id) || Boolean(this.store.lockReason(id)) ||
      this.deviceHasOpenGroup(id) || this.streams.viewing(id) ||
      this.store.sessions().some((s) => s.deviceId === id && s.state !== "closed");
  }
  private async reapWarmPoolOnce() {
    const entries = this.store.warmDevices();
    if (!entries.length) return;
    const settings = this.warmPool();
    const devices = await this.devices();
    const configured = new Map(devices.map((d) => [d.id, d]));
    let pressure: MemoryPressure = 1;
    if (settings.enabled && settings.memoryPressure)
      pressure = await this.adapters.memoryPressureLevel().then(parseMemoryPressure, () => 1 as const);
    const decision = decideWarmPool({
      now: Date.now(),
      settings,
      entries,
      booted: devices
        .filter((d) => supportsSimulatorLifecycle(d) && (d.online || d.simulatorState === "booted"))
        .map((d) => d.id),
      gone: entries
        .filter((e) => !configured.has(e.deviceId) ||
          ["shutdown", "unavailable"].includes(configured.get(e.deviceId)!.simulatorState || ""))
        .map((e) => e.deviceId),
      busy: entries.filter((e) => this.virtualDeviceBusy(e.deviceId)).map((e) => e.deviceId),
      pressure,
    });
    for (const id of decision.drop)
      if (!this.virtualDeviceBusy(id)) this.store.dropWarmDevice(id);
    for (const { deviceId, reason } of decision.close)
      await this.closeWarmDevice(deviceId, reason).catch((error) =>
        this.maintenanceDiagnostic(`Warm pool could not close ${deviceId}: ${(error as Error).message}`));
  }
  private maintenanceDiagnostic(message: string) {
    this.diagnostics.push(message);
    if (this.diagnostics.length > 100) this.diagnostics.shift();
  }
  private async closeWarmDevice(id: string, reason: WarmPoolReason) {
    // Admission and reservation share the global queue, so a device claimed
    // after the decision was made is skipped here rather than closed.
    const entry = await this.global.run(async () => {
      const current = this.store.warmDevice(id);
      if (!current || this.shuttingDown || this.changingConfig || this.virtualDeviceBusy(id)) return undefined;
      if (!this.config.config.devices.some((d) => d.id === id)) {
        this.store.dropWarmDevice(id);
        return undefined;
      }
      this.simulatorActions.set(id, "close");
      this.store.lock(id, warmPoolLock);
      return current;
    });
    if (!entry) return;
    await this.queue(id).run(async () => {
      try {
        const device = this.device(id);
        const source = this.config.config.sources.find((s) => s.id === device.captureSourceId);
        if (source?.kind === "native") await this.capture.closeSource(source);
        await this.adapters.simulator(device, "close", undefined, entry.simulatorLaunch);
        this.store.dropWarmDevice(id);
        this.store.event({
          deviceId: id,
          owner: "Warm pool",
          action: "simulator-close",
          detail: `Warm pool closed this device: ${reason}`,
        });
      } finally {
        this.simulatorActions.delete(id);
        this.store.lock(id, null);
        if (this.healthPending) await this.healthPending.catch(() => {});
        this.invalidateInventory(id);
      }
    });
  }
  private async recover() {
    // A warm-pool shutdown interrupted by a crash leaves no other owner.
    this.store.clearLocks(warmPoolLock);
    this.store.clearLocks("Fleet health restart");
    for (const session of this.store.sessions()) if (session.healthProbe) this.store.endHealthProbe(session.id);
    this.store.recoverDailyAppCleanup(dailyCleanupLock);
    for (const owned of this.store.ownedInteractions()) {
      try {
        await this.adapters.closeOwnedWda(owned.device, owned.wdaSessionId);
        this.store.clearOwnedInteraction(owned.sessionId);
      } catch (error) { this.diagnostics.push(`Device interaction cleanup requires attention: ${(error as Error).message}`); }
    }
    for (const worker of this.store.workers()) {
      try {
        await this.cleanWorker(worker);
      } catch (e) {
        this.diagnostics.push(
          `Recorder recovery requires attention: ${(e as Error).message}`,
        );
      }
    }
    for (const a of this.store
      .artifacts()
      .filter((a) => ["recording", "finalizing"].includes(a.status))) {
      a.status = "interrupted";
      a.error = "Service restarted before capture finalized.";
      this.store.putArtifact(a);
      await this.manifest(a).catch(() => {});
    }
    for (const s of this.store.sessions().filter((s) => s.state !== "closed")) {
      const pending = this.store.reservationApps(s.id) || this.store.ownedInteractions().some((owned) => owned.sessionId === s.id) || this.store
        .workers()
        .some((w) => this.store.artifact(w.id).sessionId === s.id);
      s.state = pending ? "closing" : "closed";
      s.endedAt = pending ? undefined : Date.now();
      s.closeReason = pending
        ? "Device cleanup requires attention. Connect the device and retry release."
        : "Service restarted";
      this.store.putSession(s);
      this.store.event({
        deviceId: s.deviceId,
        sessionId: s.id,
        owner: s.owner,
        action: pending ? "cleanup-required" : "released",
        detail: s.closeReason,
      });
    }
    for (const group of this.store.groups().filter((group) => group.state !== "closed")) {
      try {
        await this.closeReservationGroup(group.id, "Service restarted");
      } catch (error) {
        this.diagnostics.push(
          `Reservation group ${group.id} cleanup requires attention: ${(error as Error).message}`,
        );
      }
    }
  }
  async close() {
    this.licensing.close();
    this.shuttingDown = true;
    clearInterval(this.timer);
    clearInterval(this.warmTimer);
    await this.usbKeepAwake.close();
    await this.fleetHealthWork;
    await Promise.all(
      this.store
        .groups()
        .filter((group) => group.state !== "closed")
        .map((group) => this.closeReservationGroup(group.id, "Service stopped")),
    );
    await Promise.all(
      this.store
        .sessions()
        .filter((s) => s.state !== "closed")
        .map((s) => this.closeSession(s.id, "Service stopped")),
    );
    await Promise.all(
      [...this.simulatorActions.keys()].map((id) =>
        this.queue(id).run(async () => {}),
      ),
    );
    // Warm devices stay booted across a daemon restart; only let a pass in
    // flight finish its current shutdown.
    await Promise.all([this.reaping, this.dailyCleanup]);
    await this.streams.close();
    await Promise.all([this.captureCardThumbnails.close(), this.capture.close()]);
    await this.adapters.close();
    await Promise.all([this.healthCache.close(), this.sourceCache.close()]);
    await this.thumbnails.close();
    this.store.close();
  }
}
