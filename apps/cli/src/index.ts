#!/usr/bin/env node
import { fleetCommand } from "./fleet";
import { shareDesktopUsb } from "./usb-sharing";
import { staleVirtualDevices } from "../../../packages/core/src/discovery";
import { resolveReportRange } from "../../../packages/core/src/reports";
import { parseArgs } from "node:util";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  callOperation,
  callService,
  browserUrl,
} from "../../../packages/core/src/client";
import {
  operations,
  type DeviceConfig,
  type Operation,
  type Selector,
  type Snapshot,
  matchDevices,
  DeckError,
} from "../../../packages/core/src/local/types";
import {
  ConfigStore,
  validateConfig,
  atomicWrite,
} from "../../../packages/config/src";
import { dataDirectory } from "../../../packages/core/src/local/paths";
import { root } from "../../../packages/adapters/src";
import path from "node:path";
import { lifecycle } from "./lifecycle";
import { tailscaleCommand, tailscaleBrowserUrl } from "./tailscale";
import { networkCommand, pairCommand } from "./network";
import { discoverRegistration } from "./registration";
import { pick, parseSelector } from "./selection";
import { selectFeeds, feedQuery } from "./feeds";
import { readGroupCredential, readReservationManifest, releaseGroupCredential, reservationCommandOutput, prepareGroupCredential } from "./reservation-files";
import { checkMacUpdates, compareVersions, downloadMacUpdate } from "../../../packages/installer/src/mac-update";
import { releaseMode } from "../../../packages/licensing/src/trust";
import { version } from "../../../packages/core/src/version";
import { decksCommand, downloadCapture } from "./decks";
import { deckNameSchema } from "../../../packages/core/src/decks";
import { sharingCommand, serviceMaintenanceCommand } from "./sharing";
const help = `Device Deck · local Mac device manager
Usage: devdeck <command> [options]

  decks list|add|remove         Manage remote Deck connections on this Mac
  decks grant|grants|revoke     Grant or revoke another Deck's access to this Mac
  sharing usb SOURCE_ID[,SOURCE_ID]|off   Share selected USB inputs from this desktop
  sharing status|users         Inspect the shared Mac service and local accounts
  sharing grant USER|revoke UID Allow or revoke a local Mac account
  --deck NAME                  Use a connected Deck through the local daemon
  download ID --output FILE [--overwrite]
                               Save a capture from the selected Deck on this Mac

  init                         Create a local config file
  start | stop | status | logs  Run and inspect the daemon
  install | uninstall          Enable/remove the login service
  service <action>             Explicit start/stop/status/logs/install/uninstall
  simulator-profile install|status|uninstall
                               Manage this macOS user's Apple simulator memory profile
  version | doctor             Inspect installed version and capture readiness
  update check|download        Find/download a verified Mac installer
       [--channel beta|stable] [--output DIRECTORY]
  ui | tui | mcp               Open the dashboard, terminal UI or MCP server
  ui [--address URL|--tailscale] [--json]  Open the dashboard or print its login URL
  network enable|status|disable Configure ordinary IP/port access
       [--host 0.0.0.0] [--port PORT] [--allow-host HOST,HOST]
       [--allow-origin URL,URL] [--portal URL] [--cert FILE --key FILE]
  pair [--revoke]               Issue a local portal pairing code or revoke access
  tailscale enable|status|disable  Manage private HTTPS access over Tailscale
       [--allow-user LOGIN,LOGIN] [--https-port PORT]
  health [--fleet]              Check devices on this Deck or all connected Decks
  reset-apps [filters] [--fleet] [--yes]
                               Preview idle virtual devices; --yes removes their user apps
  discover                     Find connected targets and capture cards
  api                          Describe installed API schemas and agent workflow
  feeds                        List capture feeds and stable IDs
  view [--source NAME_OR_ID]    Open a browser feed; Left/Right switches feeds
       [--sources A,B,C] [--mux] [--browser] [--json]
  devices [filters]            List configured devices
  register --udid UDID|--avd NAME|--serial SERIAL [--name NAME] [--tags a,b]
                               Register a discovered device non-interactively
  unregister --device ID --yes | --stale-virtual --yes
                               Remove registered devices discovery no longer finds
  sources | sessions | captures | history
  reports [--range day|week|month|custom] [--start YYYY-MM-DD --end YYYY-MM-DD]
  config [get|import|export|validate] [file]
  reserve [filters] --owner NAME --reason TEXT
  reserve MANIFEST.json --result-file FILE --json [--wait SECONDS]
                               Atomically reserve and ready a device group;
                               --wait retries while devices are held
  renew | release              Use --session ID --lease TOKEN
  renew | release RESULT.json  Renew or release a reservation group
  remote [filters]             Interactive remote and device picker
  apple-pair [filters]         Reserve and pair Apple TV with its on-screen PIN
  input --key Home             Use --session and --lease; or --text TEXT
  screenshot [--clipboard]     Use --session and --lease
  record start|stop            Use --session and --lease
  lock|unlock|restart [filters] --reason TEXT
  takeover [filters] --owner NAME --reason TEXT --yes
  call OPERATION JSON          Every shared API operation, including metadata

Filters: --device NAME_OR_ID --platform Roku|Android|Apple|Other --name TEXT
         --kind physical|virtual --form-factor phone|tv|other --tags ci,nightly
         --model iPhone-17-Pro|pixel_9 --runtime iOS-26-2|system-images;android-35;...
         --state free|reserved|online|offline|locked --capabilities key,record
Options: --json --ttl MINUTES --mode clean|annotated

Interactive remote reserves a device with a reason. Arrow keys navigate;
Enter selects, b is Back, h is Home, s takes a screenshot, r toggles recording,
t sends text and q releases and quits. Noninteractive selectors never prompt.
Captures save in the configured Mac folder. Removing a capture moves it to
Device Deck trash; permanent deletion is an explicit API action.
Exit codes: 0 success, 1 service/operation failure, 2 invalid arguments.
`;
const optionTypes: Record<string, { type: "string" | "boolean" }> =
  Object.fromEntries(
    [
      "device",
      "platform",
      "kind",
      "form-factor",
      "model",
      "runtime",
      "udid",
      "avd",
      "serial",
      "wait",
      "tags",
      "name",
      "state",
      "capabilities",
      "owner",
      "reason",
      "session",
      "lease",
      "ttl",
      "key",
      "text",
      "mode",
      "range",
      "start",
      "end",
      "source",
      "sources",
      "channel",
      "key-file",
      "output",
      "result-file",
      "allow-user",
      "https-port",
      "host",
      "port",
      "allow-host",
      "allow-origin",
      "portal",
      "cert",
      "address",
      "deck",
      "token-file",
    ].map((k) => [k, { type: "string" }]),
  );
for (const key of ["fleet", "json", "help", "clipboard", "yes", "mux", "browser", "version", "tailscale", "revoke", "stale-virtual", "overwrite"])
  optionTypes[key] = { type: "boolean" };
try {
  const args = process.argv.slice(2);
  for (let i = 0; i + 1 < args.length && args[i] !== "--"; i++) {
    if (args[i] === "--lease" && /^-[A-Za-z0-9_-]{42}$/.test(args[i + 1]))
      args.splice(i, 2, `--lease=${args[i + 1]}`);
  }
  const { values: v, positionals: p } = parseArgs({
    args,
    allowPositionals: true,
    options: optionTypes,
  });
  const command = v.version ? "version" : p[0] === "service" ? (p[1] || "status") : p[0];
  if (v.deck) process.env.DEVICE_DECK_TARGET = String(v.deck);
  const targetDeck = process.env.DEVICE_DECK_TARGET;
  if (targetDeck && targetDeck !== "local") {
    deckNameSchema.parse(targetDeck);
    if (["start", "stop", "install", "uninstall", "logs", "init", "network", "pair", "tailscale", "update", "decks", "sharing", "simulator-profile", "prepare-update", "cancel-update"].includes(command || ""))
      throw new DeckError("arguments", "This command manages the local Mac. Use --deck local or run it on the host Mac.", 400);
  }
  if (p[0] === "service" && !["start", "stop", "status", "logs", "install", "uninstall", "prepare-update", "cancel-update"].includes(command)) throw new DeckError("arguments", "Use service start, stop, status, logs, install or uninstall.", 400);
  if (!command || v.help) {
    console.log(help);
  } else {
    const selector = parseSelector(v);
    const lease = () => {
      if (!v.session || !v.lease)
        throw new DeckError(
          "arguments",
          "Supply --session and --lease from reserve.",
          400,
        );
      return { sessionId: String(v.session), leaseToken: String(v.lease) };
    };
    const reason = () => {
      if (!v.reason)
        throw new DeckError(
          "arguments",
          "Supply --reason explaining the action.",
          400,
        );
      return String(v.reason);
    };
    let result: unknown;
    if (command === "reset-apps" || command === "health") {
      if ((v.fleet && targetDeck && targetDeck !== "local") || p.length > 1)
        throw new DeckError("arguments", "Choose --fleet or --deck NAME and pass selectors as flags.", 400);
      const rows = await fleetCommand(command, targetDeck || "local", Boolean(v.fleet), selector, Boolean(v.yes));
      if (rows.some(row => row.ok === false)) process.exitCode = 1;
      result = rows;
    } else if (command === "sharing") result = p[1] === "usb" ? await shareDesktopUsb(p[2]) : await sharingCommand(p[1] || "status", p[2]);
    else if (command === "simulator-profile") {
      const action = p[1] ?? "status";
      if (p.length > 2 || !["install", "status", "uninstall"].includes(action))
        throw new DeckError("arguments", "Use simulator-profile install, status or uninstall.", 400);
      const helper = path.join(root, "scripts/install-simulator-memory-profile.py");
      const check = spawnSync("/usr/bin/python3", [helper, action], { encoding: "utf8", timeout: 30000 });
      if (check.error) throw check.error;
      if (check.status !== 0)
        throw new DeckError("simulator-memory-profile", (check.stderr || check.stdout).trim() || "The simulator profile helper exited unexpectedly.", 503);
      result = check.stdout.trim();
    }
    else if (command === "prepare-update" || command === "cancel-update") result = await serviceMaintenanceCommand(command);
    else if (command === "decks") result = await decksCommand(p[1] || "list", p[2], { address: v.address as string | undefined, tokenFile: v["token-file"] as string | undefined, output: v.output as string | undefined });
    else if (command === "download") result = await downloadCapture(p[1], v.output as string | undefined, { overwrite: Boolean(v.overwrite) });
    else if (command === "version") result = { version, mode: releaseMode, platform: process.platform, arch: process.arch };
    else if (command === "doctor") {
      let metadata: unknown;
      try { metadata = JSON.parse(await readFile(path.join(root, "build/build-metadata.json"), "utf8")); } catch {}
      try {
        const inventory: Snapshot = await callOperation("inventory");
        result = { version, mode: releaseMode, build: metadata, service: "running", license: inventory.license, diagnostics: inventory.diagnostics, devices: inventory.devices.length, sources: inventory.sources.length };
      } catch (error) {
        result = { version, mode: releaseMode, build: metadata, service: "unavailable", message: (error as Error).message, next: "Open Device Deck.app or run devdeck service start, then run devdeck doctor again." };
        process.exitCode = 1;
      }
    } else if (command === "update") {
      const action = p[1] || "check";
      if (!["check", "download"].includes(action) || (v.channel && !["beta", "stable"].includes(String(v.channel)))) throw new DeckError("arguments", "Use update check|download with --channel beta|stable.", 400);
      const release = await checkMacUpdates({ ...(v.channel ? { channel: String(v.channel) as "beta" | "stable" } : {}) });
      if (!release) result = { currentVersion: version, available: false, message: `You are running Device Deck ${version}. No verified signed installer with bundled recording tools is available for this Mac yet. Try again later.` };
      else if (action === "check") {
        const latestVersion = release.manifest.version;
        const available = compareVersions(latestVersion, version) > 0;
        const message = available
          ? `Device Deck ${latestVersion} is available (currently running ${version}).`
          : `Device Deck ${version} is up to date (latest available: ${latestVersion}).`;
        result = { currentVersion: version, latestVersion, available, message, release: release.manifest };
      }
      else {
        if (compareVersions(release.manifest.version, version) < 0) throw new Error("The available package is older than this version. Automatic downgrade is not supported.");
        const file = await downloadMacUpdate(release, path.resolve(String(v.output || path.join(dataDirectory(), "updates"))));
        result = { file, version: release.manifest.version, signing: release.manifest.signing, next: "Open Device Deck and choose Check for updates to install safely for all Mac accounts." };
      }
    } else if (command === "status") result = await callService("health");
    else if (
      ["start", "stop", "install", "uninstall", "logs"].includes(command)
    )
      result = await lifecycle(command);
    else if (command === "init") {
      const store = new ConfigStore(path.join(dataDirectory(), "config.json"));
      await store.load();
      result = { file: store.file, config: store.config };
    } else if (command === "network") {
      result = await networkCommand(p[1] || "status", {
        ...(v.host !== undefined ? { host: String(v.host) } : {}),
        ...(v.port !== undefined ? { port: String(v.port) } : {}),
        ...(v["allow-host"] !== undefined ? { allowHost: String(v["allow-host"]) } : {}),
        ...(v["allow-origin"] !== undefined ? { allowOrigin: String(v["allow-origin"]) } : {}),
        ...(v.portal !== undefined ? { portal: String(v.portal) } : {}),
        ...(v.cert !== undefined ? { cert: String(v.cert) } : {}),
        ...(v.key !== undefined ? { key: String(v.key) } : {}),
      });
    } else if (command === "pair") {
      result = await pairCommand(Boolean(v.revoke));
    } else if (command === "tailscale") {
      const action = p[1] || "status";
      const access = await tailscaleCommand(action, {
        ...(v["allow-user"] !== undefined ? { allowUser: String(v["allow-user"]) } : {}),
        ...(v["https-port"] !== undefined ? { httpsPort: String(v["https-port"]) } : {}),
      });
      if (action === "status" && !access.healthy) process.exitCode = 1;
      result = access;
    } else if (command === "ui") {
      if (v.tailscale && v.address) throw new DeckError("arguments", "Use --address or --tailscale, not both.");
      const url = v.tailscale ? await tailscaleBrowserUrl() : await browserUrl(undefined, v.address ? String(v.address) : undefined);
      if (v.json) result = { url };
      else {
        spawn("/usr/bin/open", [url], { stdio: "ignore" });
        result = `Opened ${v.tailscale ? "Tailscale" : v.address ? "network" : "local"} dashboard.`;
      }
    } else if (command === "feeds" || command === "view") {
      const cards = await callOperation("capture-cards.list");
      if (command === "feeds") {
        if (v.json) result = cards;
        else {
          console.table(
            cards.sources.map((s: any) => ({
              name: s.name,
              id: s.id,
              hardware: s.uniqueId,
              status: s.status,
            })),
          );
          for (const diagnostic of cards.diagnostics) console.error(diagnostic);
        }
      } else {
        if (v.source && v.sources)
          throw new DeckError(
            "arguments",
            "Use --source or --sources, not both.",
            400,
          );
        const current = await callOperation("config.get");
        let requested = String(v.source || v.sources || "") || undefined;
        if (Object.values(selector).some((value) => value !== undefined)) {
          if (requested)
            throw new DeckError(
              "arguments",
              "Choose device filters or source selectors.",
              400,
            );
          const inventory: Snapshot = await callOperation("inventory");
          const devices = matchDevices(
            inventory.devices,
            inventory.sessions,
            selector,
          );
          requested = devices
            .map((d) => d.captureSourceId)
            .filter(Boolean)
            .join(",");
          if (!requested)
            throw new DeckError(
              "arguments",
              "Matching devices have no USB capture feeds.",
              400,
            );
        }
        const registered = cards.sources.filter((s: any) =>
          current.config.sources.some((c: any) => c.id === s.id),
        );
        const feeds = selectFeeds(
          requested || !registered.length ? cards.sources : registered,
          requested,
        );
        const config = structuredClone(current.config);
        for (const s of feeds)
          if (!config.sources.some((c: any) => c.id === s.id))
            config.sources.push({
              id: s.id,
              name: s.name,
              kind: s.kind,
              uniqueId: s.uniqueId,
            });
        if (config.sources.length !== current.config.sources.length)
          await callOperation("config.save", {
            config,
            revision: current.revision,
          });
        const url = await browserUrl(
          feedQuery(
            feeds.map((s) => s.id),
            Boolean(v.mux),
          ),
        );
        if (v.json)
          result = {
            url,
            layout: v.mux ? "grid" : "single",
            feeds: feeds.map((s) => ({ id: s.id, name: s.name })),
          };
        else {
          spawn("/usr/bin/open", [url], { stdio: "ignore" });
          result = `Opened ${feeds.length} feed${feeds.length === 1 ? "" : "s"} in ${v.mux ? "split-screen" : "single-feed"} view. Left/Right: switch · G: grid · F: fullscreen.`;
        }
      }
    } else if (command === "mcp" || command === "tui") {
      await import(
        command === "mcp"
          ? "../../../packages/mcp/src/index"
          : "../../tui/src/index"
      );
    } else if (command === "api") result = await callOperation("api.describe", {});
    else if (command === "discover") result = await callOperation("discover", { refresh: true });
    else if (command === "register") {
      const wanted = { udid: v.udid ? String(v.udid).toLowerCase() : undefined, avd: v.avd ? String(v.avd) : undefined, serial: v.serial ? String(v.serial) : undefined };
      if (!wanted.udid && !wanted.avd && !wanted.serial) throw new DeckError("arguments", "Supply --udid, --avd or --serial.", 400);
      const { found, match } = await discoverRegistration(wanted);
      const current = await callOperation("config.get");
      const config = structuredClone(current.config);
      const tags = typeof v.tags === "string" ? v.tags.split(",").map((tag) => tag.trim()).filter(Boolean) : [];
      const index = config.devices.findIndex((d: DeviceConfig) => d.id === match.id);
      const existing: DeviceConfig | undefined = index >= 0 ? config.devices[index] : undefined;
      const registered = {
        ...(existing || {}),
        ...match,
        name: v.name ? String(v.name) : existing?.name || match.name,
        tags: [...new Set([...(existing?.tags || []), ...tags])],
      };
      if (existing) config.devices[index] = registered; else config.devices.push(registered);
      for (const source of found.sources.filter((s) => s.deviceId === match.id))
        if (!config.sources.some((c: { id: string }) => c.id === source.id)) config.sources.push(source);
      const saved = await callOperation("config.save", { config, revision: current.revision });
      result = { registered: saved.config.devices.find((device: DeviceConfig) => device.id === registered.id), created: !existing };
    } else if (command === "unregister") {
      if (!v.yes) throw new DeckError("arguments", "Unregister requires --yes.", 400);
      const current = await callOperation("config.get");
      const config = structuredClone(current.config);
      let removed: DeviceConfig[];
      if (v["stale-virtual"]) {
        const found = await callOperation("discover", { refresh: true });
        removed = staleVirtualDevices(config, found);
      } else if (v.device) {
        const wanted = String(v.device).toLowerCase();
        removed = config.devices.filter((d: DeviceConfig) => [d.id.toLowerCase(), d.name.toLowerCase()].includes(wanted));
        if (!removed.length) throw new DeckError("no-match", "No registered device matches --device.", 404);
      } else throw new DeckError("arguments", "Supply --device ID or --stale-virtual.", 400);
      const ids = new Set(removed.map((d) => d.id));
      const sourceIds = new Set(removed.map((d) => d.captureSourceId).filter(Boolean));
      config.devices = config.devices.filter((d: DeviceConfig) => !ids.has(d.id));
      config.sources = config.sources.filter((s: { id: string; kind: string }) => !(s.kind === "native" && sourceIds.has(s.id)));
      if (removed.length) await callOperation("config.save", { config, revision: current.revision });
      result = { removed: removed.map((d) => ({ id: d.id, name: d.name, model: d.model })) };
    }
    else if (command === "config") {
      const sub = p[1] || "get";
      if (sub === "validate") {
        if (!p[2]) throw new Error("Supply a JSON file.");
        result = validateConfig(JSON.parse(await readFile(p[2], "utf8")));
      } else {
        const current = await callOperation("config.get");
        if (sub === "get") result = current;
        else if (sub === "export") {
          if (!p[2]) throw new Error("Supply an output file.");
          await atomicWrite(
            path.resolve(p[2]),
            JSON.stringify(current.config, null, 2) + "\n",
          );
          result = "Configuration exported.";
        } else if (sub === "import") {
          if (!p[2]) throw new Error("Supply a JSON file.");
          result = await callOperation("config.save", {
            config: JSON.parse(await readFile(p[2], "utf8")),
            revision: current.revision,
          });
        } else throw new Error("Unknown config command.");
      }
    } else if (command === "license") {
      result = await callOperation("license.status", {});
    } else if (command === "reports") {
      let request;
      try {
        request = operations["reports.get"].parse({
          ...(v.range ? { preset: v.range } : {}),
          ...(v.start ? { start: v.start } : {}),
          ...(v.end ? { end: v.end } : {}),
        });
        resolveReportRange(request);
      } catch (e) {
        throw new DeckError("arguments", (e as Error).message, 400);
      }
      result = await callOperation("reports.get", request);
    } else if (
      ["devices", "sources", "sessions", "captures", "history"].includes(
        command,
      )
    ) {
      const data: Snapshot = await callOperation("inventory");
      result =
        command === "devices"
          ? matchDevices(data.devices, data.sessions, selector)
          : command === "history"
            ? data.events
            : command === "captures"
              ? data.artifacts
              : data[command as "sources" | "sessions"];
      if (command === "devices" && !v.json) {
        console.table(
          (result as Snapshot["devices"]).map((d) => ({
            name: d.name,
            platform: d.platform,
            kind: d.kind,
            health: d.online ? "online" : "offline",
            state: d.locked
              ? "locked"
              : data.sessions.find(
                  (s) => s.deviceId === d.id && s.state !== "closed",
                )?.owner || "free",
            source: d.captureSourceId || "none",
          })),
        );
        result = undefined;
      }
    } else if (command === "reserve") {
      if (p[1]) {
        const manifest = await readReservationManifest(path.resolve(p[1]));
        const resultFile = v["result-file"]
          ? path.resolve(String(v["result-file"]))
          : undefined;
        const credential = resultFile
          ? await prepareGroupCredential(
              resultFile,
              manifest.groupId,
              () => randomBytes(32).toString("base64url"),
            )
          : {
              groupId: manifest.groupId,
              leaseToken: randomBytes(32).toString("base64url"),
            };
        const deadline = v.wait ? Date.now() + Number(v.wait) * 1000 : 0;
        if (v.wait && !(Number.isFinite(Number(v.wait)) && Number(v.wait) > 0)) throw new DeckError("arguments", "--wait takes a finite positive number of seconds.", 400);
        let acquired;
        for (;;) {
          try {
            acquired = await callOperation(
              "sessions.reserveGroup",
              { ...manifest, leaseToken: credential.leaseToken },
            );
            break;
          } catch (error) {
            const retryable = error instanceof DeckError && ["group-no-match", "group-preparing"].includes(error.code);
            if (!retryable || Date.now() >= deadline) throw error;
            console.error(`Waiting for devices (${Math.ceil((deadline - Date.now()) / 1000)}s left): ${(error as Error).message}`);
            await new Promise((resolve) => setTimeout(resolve, 5000));
          }
        }
        if (resultFile)
          await atomicWrite(resultFile, JSON.stringify({ ...acquired, ...(targetDeck && targetDeck !== "local" ? { deck: targetDeck } : {}) }, null, 2) + "\n");
        result = reservationCommandOutput(acquired, resultFile);
      } else {
        const device = await pick(selector, !v.json);
        result = await callOperation("sessions.reserve", {
          selector: { device: device.id },
          owner: String(v.owner || "CLI"),
          reason: reason(),
          ...(v.ttl ? { ttlMinutes: Number(v.ttl) } : {}),
        });
      }
    } else if (command === "renew" || command === "release") {
      if (p[1]) {
        const credential = await readGroupCredential(path.resolve(p[1]));
        result = command === "release"
          ? await releaseGroupCredential(credential)
          : await callOperation("sessions.renewGroup", {
              ...credential,
              ...(v.ttl ? { ttlMinutes: Number(v.ttl) } : {}),
            });
      } else {
        result = await callOperation(
          command === "renew" ? "sessions.renew" : "sessions.release",
          {
            ...lease(),
            ...(command === "renew" && v.ttl
              ? { ttlMinutes: Number(v.ttl) }
              : {}),
          },
        );
      }
    }
    else if (command === "takeover") {
      if (!v.yes) throw new Error("Takeover requires --yes and --reason.");
      const device = await pick(selector, !v.json);
      result = await callOperation("sessions.takeover", {
        deviceId: device.id,
        owner: String(v.owner || "CLI"),
        reason: reason(),
        confirmed: true,
      });
    } else if (["lock", "unlock", "restart"].includes(command)) {
      const d = await pick(selector, !v.json);
      result = await callOperation("devices.bulk", {
        ids: [d.id],
        action: command,
        reason: reason(),
      });
    } else if (command === "input")
      result = await callOperation("remote.input", {
        ...lease(),
        ...(v.key ? { key: v.key } : {}),
        ...(v.text ? { text: v.text } : {}),
      });
    else if (command === "screenshot")
      result = await callOperation("captures.screenshot", {
        ...lease(),
        ...(v.mode ? { mode: v.mode } : {}),
        ...(v.clipboard ? { clipboard: true } : {}),
      });
    else if (command === "record") {
      if (!["start", "stop"].includes(p[1]))
        throw new Error("Use record start or record stop.");
      result = await callOperation(
        p[1] === "start" ? "recordings.start" : "recordings.stop",
        { ...lease(), ...(p[1] === "start" && v.mode ? { mode: v.mode } : {}) },
      );
    } else if (command === "call") {
      if (!Object.hasOwn(operations, p[1]))
        throw new Error("Unknown API operation.");
      result = await callOperation(p[1] as Operation, JSON.parse(p[2] || "{}"));
    } else if (command === "apple-pair") {
      if (!process.stdin.isTTY)
        throw new Error(
          "Pairing PIN requires a terminal. Agents can use pairing.start and pairing.finish.",
        );
      const device = await pick(selector);
      const acquired = await callOperation("sessions.reserve", {
        selector: { device: device.id },
        owner: String(v.owner || "CLI"),
        reason: "Pair Apple TV Companion",
      });
      const l = {
        sessionId: acquired.session.id,
        leaseToken: acquired.leaseToken,
      };
      try {
        await callOperation("pairing.start", l);
        const rl = createInterface({
          input: process.stdin,
          output: process.stdout,
        });
        let pin: string;
        try {
          pin = await rl.question("PIN shown on Apple TV: ");
        } finally {
          rl.close();
        }
        result = await callOperation("pairing.finish", { ...l, pin });
      } finally {
        await callOperation("sessions.release", l);
      }
    } else if (command === "remote") {
      if (!process.stdin.isTTY)
        throw new Error(
          "Interactive remote requires a terminal. Use input for scripts.",
        );
      const device = await pick(selector);
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      const why = String(
        v.reason || (await rl.question("Reservation reason: ")),
      );
      rl.close();
      const acquired = await callOperation("sessions.reserve", {
        selector: { device: device.id },
        owner: String(v.owner || "CLI"),
        reason: why,
      });
      const { interactiveRemote } = await import("../../tui/src/remote");
      await interactiveRemote(device, acquired);
    } else
      throw new DeckError(
        "arguments",
        "Unknown command. Run devdeck --help.",
        400,
      );
    if (result !== undefined)
      console.log(
        typeof result === "string" && !v.json
          ? result
          : JSON.stringify(result, null, 2),
      );
  }
} catch (error) {
  const e = error as DeckError;
  console.error(
    JSON.stringify({
      error: e.code || "operation-failed",
      message: e.message,
      ...(e.details ? { details: e.details } : {}),
    }),
  );
  process.exitCode =
    e.code === "arguments" || e.code?.startsWith("ERR_PARSE_ARGS") ? 2 : 1;
}
