# Device groups for CI and agent work

A reservation group acquires every device a run needs before any test starts. The request describes capabilities and stable operator tags, not friendly names or temporary emulator serials. Device Deck selects distinct devices, claims all logical devices and capture sources in one SQLite transaction, starts stopped virtual devices in parallel, and returns only after every member is ready. If selection or preparation fails, no partial group remains available to the run.

## Configure the pool

Register each device once. In **Devices → Edit**, add comma-separated tags such as `ci`, `nightly`, or `shared-lab`. Tags are operator policy: discovery does not invent them and editing or rediscovery preserves them. A request can combine:

- `platform`: `Roku`, `Android`, `Apple`, or `Other`
- `kind`: `physical` or `virtual`
- `formFactor`: `phone`, `tv`, or `other`
- `tags`: every listed tag must be present
- the existing `device`, `name`, `state`, and `capabilities` criteria

Form factor comes from stable connection/input metadata, not a friendly name. iPad-class touch devices are currently in the `phone` class; use tags when a pool needs a narrower policy.

Physical devices must already be online. A stopped registered Apple simulator or Android AVD is eligible when its saved UDID/AVD identity can launch it. Device Deck never installs runtimes, SDKs, AVDs, or simulators.

After claiming the complete set, Device Deck gives each member up to two minutes to stabilize while it rechecks readiness and transient Android AVD identity. This wait belongs to the allocator; CI jobs and test suites do not add sleeps. A virtual device already starting remains externally owned and is never shut down by group cleanup. Device Deck records `startedByGroup` immediately before it launches a definitively stopped virtual device, and release restores only those recorded cold starts. Android group launches also receive a random, durable process marker before spawn. If ADB is still offline and cannot report the AVD identity during rollback, Device Deck may stop only the process carrying both that marker and the expected AVD name; an unmarked or ambiguous emulator remains untouched and cleanup stays pending. A timeout reports the affected group, alias, device, and last readiness detail, then rolls back the complete group.

### Android emulator networking

At the start of each single or group reservation, Device Deck turns off airplane mode, enables Wi-Fi and phone data, and disables the chain3 test firewall on images that support it. It checks the guest for an UP, non-loopback interface with an IPv4 address. A phone can qualify through Wi-Fi or cellular, and a TV can qualify through Ethernet even when the host has lost internet access.

If the guest still lacks that interface after six one-second waits, Device Deck records an `android-network-recycle` event with the AVD name, ADB port, serial and observed interfaces. It shuts down that instance and cold boots the same AVD from its existing user data. If the replacement also fails the check, Device Deck closes it and fails the reservation. Retrying an active group request preserves the radio settings of the running test.

### Android emulator memory

Add `android-low-ram` to an Android virtual device's tags to request **1,536 MiB of guest RAM** whenever Device Deck starts that AVD. The Android SDK emulator receives `-lowram -memory 1536 -no-snapshot`. A tagged launch cold boots from the existing user data and skips Quick Boot snapshot loading and saving. It uses the device's usual renderer, audio, input and installed apps. The host emulator process also uses memory for graphics and emulation, so its footprint can exceed the guest RAM setting.

An enrolled Apple simulator binding includes `simulatorMemoryProfile: { kind: "apple-simslim", udid }` after the daemon verifies that exact simulator as the owning macOS user. Group replays verify again. A shared Deck client can compare this UDID to the leased connection without accessing another user’s simulator files.

Set `settings.defaultAndroidAvdMemoryProfile` to `"low-ram"` on a Deck to tag future AVD registrations automatically. Dashboard discovery, CLI registration and configuration saves share this setting. Already registered AVDs keep their tags. A new AVD explicitly tagged `android-full-ram` keeps the RAM from its AVD configuration. Omitting the setting or selecting `"stock"` keeps automatic tagging off.

On an enrolled Deck, general single and group reservations skip AVDs tagged `android-full-ram`. To reserve one, request the `android-full-ram` tag, its exact ID, or its exact friendly name. AVDs stay visible in inventory. A reservation selector can include `"tags": ["ci", "android-low-ram"]` to choose from those devices. Before handing a tagged device to a caller, Device Deck checks the guest's usable RAM on the exact ADB transport. A running AVD within budget can be reused. An over-budget AVD stays running and the request returns its measured RAM. Once current work finishes, close it and launch it through Device Deck. To return to the AVD's configured RAM, replace the low-RAM tag with `android-full-ram` and cold start it.

To check the guest's actual RAM, run `adb -P PORT -s SERIAL shell cat /proc/meminfo` with the port and serial returned by the reservation. `MemTotal` excludes memory reserved by the kernel. Measure the host QEMU process separately for RAM savings. See the [Android Emulator command-line reference](https://developer.android.com/studio/run/emulator-commandline#startup-options).

## Manifest and CLI

Create an ephemeral manifest after the test planner has selected its suites:

The shipped [`examples/ci-reservation.json`](../examples/ci-reservation.json)
is a starting point; replace its group ID and emit only the aliases selected
for the current run.

```json
{
  "version": 1,
  "groupId": "TantaWowa/hosanna-ui/35732895965/1/framework-regressions",
  "owner": "GitHub Actions",
  "reason": "Selected framework regression suites",
  "ttlMinutes": 240,
  "requests": {
    "androidPhone": {
      "selector": {
        "platform": "Android",
        "kind": "virtual",
        "formFactor": "phone",
        "tags": ["ci"]
      }
    },
    "androidTv": {
      "selector": {
        "platform": "Android",
        "kind": "virtual",
        "formFactor": "tv",
        "tags": ["ci"]
      }
    }
  }
}
```

Reserve once, before the test commands, and keep the result file private:

```sh
devdeck reserve "$RUNNER_TEMP/device-request.json" \
  --result-file "$RUNNER_TEMP/device-reservation.json" --json
```

`--result-file` is important. The CLI generates a random group credential and atomically writes `{groupId,leaseToken}` to that owner-only file before it sends the request. On success it replaces the file with the full response. Cleanup therefore retains authority even if the CLI is interrupted or the HTTP response is lost after the daemon commits the group. Shell redirection alone cannot provide that guarantee.

When `--result-file` is present, stdout deliberately omits `leaseToken`; it is safe to keep `--json` output in a CI log. The private result file is authoritative. Repeating the same command with the same manifest and result path reuses the existing credential rather than replacing it. An already-active matching request returns the persisted original bindings without depending on a fresh identity lookup; it still verifies that every member is online. A request still preparing asks the caller to retry shortly. A different group ID or manifest cannot reuse that credential.

The private result file (and the raw API response) has this shape:

```json
{
  "groupId": "TantaWowa/hosanna-ui/35732895965/1/framework-regressions",
  "leaseToken": "SECRET",
  "createdAt": 0,
  "expiresAt": 14400000,
  "devices": {
    "androidPhone": {
      "sessionId": "SESSION_ID",
      "id": "CONFIGURED_DEVICE_ID",
      "name": "CI Android phone",
      "platform": "Android",
      "kind": "virtual",
      "connection": {
        "type": "adb",
        "serial": "emulator-5570",
        "avdName": "Hosanna_Phone_API_36",
        "port": 5037
      },
      "startedByGroup": true
    }
  }
}
```

Use the returned concrete connection (`connection.serial` for Android and `connection.udid` for Apple) with the existing test runner. The test suite does not need a Device Deck dependency.

Always release in the job's unconditional cleanup:

```sh
devdeck release "$RUNNER_TEMP/device-reservation.json"
```

Release requires the group credential, is idempotent, and closes every member session. Virtual devices that this group cold-started stay booted in the [warm pool](simulator-controls.md#warm-pool) for the next reservation; with the warm pool disabled they are shut down on release. Healthy virtual devices reused by the group stay running. A request with `"state": "offline"` still gets a cold start (`startedByGroup: true`). If the prewritten credential exists but admission definitely failed before creating a group, CLI release reports `not-found` successfully. An incorrect credential for an existing group still fails.

Long-running agent work can extend the shared expiry:

```sh
devdeck renew "$RUNNER_TEMP/device-reservation.json" --ttl 60
```

TTL expiry and daemon restart use the same whole-group cleanup path, providing a safety net for cancelled jobs and dead agents. A cleanup that cannot be verified leaves the group closing and its devices maintenance-locked; retry release after fixing the underlying simulator/device problem.

## JavaScript and operation API

Source builds and unpacked releases include the supported Node ESM entry point `build/client.mjs`. It exports `callOperation`, `createReservationGroupLeaseToken`, `reserveDeviceGroup`, `renewDeviceGroup`, and `releaseDeviceGroup`. Persist the generated token in a private file before calling reserve; the CLI remains the simplest crash-safe implementation because `--result-file` performs that write for you.

```js
import {
  createReservationGroupLeaseToken,
  reserveDeviceGroup,
  releaseDeviceGroup,
} from "/absolute/path/to/device-deck/build/client.mjs";

const leaseToken = createReservationGroupLeaseToken();
// Atomically persist {groupId: manifest.groupId, leaseToken} with mode 0600 here.
const reservation = await reserveDeviceGroup(manifest, leaseToken);
try {
  // Use reservation.devices.*.connection with the existing test runner.
} finally {
  await releaseDeviceGroup(manifest.groupId, leaseToken);
}
```

Raw HTTP/MCP callers use `sessions.reserveGroup`, `sessions.renewGroup`, and `sessions.releaseGroup`; the reserve operation requires the client-generated `leaseToken` in addition to the manifest fields.

The secret token owns all member sessions, so it can also be used with a returned member `sessionId` for normal input/capture operations. Group members cannot be individually renewed, released, or taken over; release the group to preserve its all-or-nothing lifecycle.

## Runner requirements

Each runner host needs:

1. Device Deck installed and its daemon running as the same account that owns the registered simulators and SDKs.
2. Every eligible target registered with stable identity and explicit pool tags.
3. Physical devices kept online; virtual runtimes/AVDs installed and launchable.
4. Enough available devices to satisfy the requested group. Concurrent sessions have no license limit.
5. A unique group ID including repository, run ID, attempt, and job identity.
6. An ephemeral manifest produced by that project's own test decision tree, one pre-test reserve, use of the returned concrete connections, and unconditional release.

Do not put Device Deck calls inside every test or teach a shared test framework about one lab allocator. The project/CI orchestration layer knows which suites were selected; Device Deck owns allocation and lifecycle; the existing test runner consumes concrete device identifiers.

When a group cannot be formed, `group-no-match` details list each alias, its selector, matching configured device IDs/names, and why each match is unusable (offline physical device, missing virtual identity/runtime, lock, or active reservation). If every alias has usable matches but the complete assignment still fails, the aliases are competing for the same device or capture source.
