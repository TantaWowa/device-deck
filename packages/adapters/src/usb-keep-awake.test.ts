import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { listAndroidUsb, watchUsbAttachments } from "./usb-keep-awake";

test("USB discovery binds authorized Android devices to local transport IDs, including devices without a USB column", async () => {
  const listing = [
    "List of devices attached",
    "phone device usb:12 transport_id:3",
    "tablet device transport_id:4",
    "wireless:5555 device transport_id:5",
    "emulator-5554 device transport_id:6",
    "untrusted unauthorized usb:13 transport_id:7",
    "disconnected offline usb:14 transport_id:8",
  ].join("\n");
  const probes: string[][] = [];
  const result = await listAndroidUsb("adb-custom", 5040, "server.jar", new AbortController().signal, async (tool, args) => {
    assert.equal(tool, "adb-custom");
    assert.deepEqual(args.slice(0, 4), ["-H", "127.0.0.1", "-P", "5040"]);
    if (args.includes("devices")) return { stdout: Buffer.from(listing), stderr: "" };
    probes.push(args.slice(4));
    return { stdout: Buffer.from(args.includes("4") ? "usb:23" : "unknown"), stderr: "" };
  });
  assert.deepEqual([...result.keys()], ["phone/3", "tablet/4"]);
  assert.deepEqual(probes, [["-t", "4", "get-devpath"], ["-t", "5", "get-devpath"]]);
});

test("multiple USB holds stop on unplug or disable and restart on a new attachment", { timeout: 3000 }, async () => {
  const controller = new AbortController();
  const opened: string[] = [], closed: string[] = [];
  const hold = (id: string) => async (signal: AbortSignal) => {
    opened.push(id);
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    closed.push(id);
  };
  let keys = ["A/1", "B/2"];
  const waitUntil = async (condition: () => boolean) => { while (!condition()) await delay(1); };
  const failures: string[] = [];
  const monitor = watchUsbAttachments(async () => new Map(keys.map(id => [id, hold(id)])), controller.signal, e => failures.push(e), 2);
  try {
    await waitUntil(() => opened.length === 2);
    keys = ["B/2", "A/3"];
    await waitUntil(() => opened.includes("A/3"));
    assert.deepEqual(closed, ["A/1"]);
  } finally {
    controller.abort();
    await monitor;
  }
  assert.deepEqual(opened, ["A/1", "B/2", "A/3"]);
  assert.deepEqual(closed.sort(), opened.sort());
  assert.deepEqual(failures, []);
});

test("failed holds retry while connected and an unsupported device waits for reattachment", { timeout: 3000 }, async () => {
  const stop = new AbortController();
  let attempts = 0;
  const errors: string[] = [];
  const monitor = watchUsbAttachments(async () => new Map([["phone", async () => {
    if (++attempts === 1) throw new Error("Unlock the device");
  }]]), stop.signal, message => errors.push(message), 2, 2);
  try {
    while (attempts < 2) await delay(1);
    await delay(12);
    assert.equal(attempts, 2);
  } finally {
    stop.abort();
    await monitor;
  }
  assert.deepEqual(errors, ["phone: Unlock the device"]);
});
