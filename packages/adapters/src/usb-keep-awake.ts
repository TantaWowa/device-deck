import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { available, run, start, stop } from "./process";
import { keepAndroidUsbAwake } from "./scrcpy";
import { SCRCPY_VERSION } from "./scrcpy-protocol";

type Hold = (signal: AbortSignal) => Promise<void>;
type Attachments = Map<string, Hold>;
type Diagnostic = (message: string) => void;
type Options = { adb: string; ports: number[] };

export async function watchUsbAttachments(
  list: (signal: AbortSignal) => Promise<Attachments>, signal: AbortSignal, report: Diagnostic,
  interval = 3000, retry = 15_000,
) {
  const workers = new Map<string, { abort: AbortController; done: Promise<void> }>();
  async function hold(key: string, run: Hold, signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await run(signal);
        return; // An unsupported device stays skipped for this attachment.
      } catch (error) {
        if (signal.aborted) return;
        report(`${key}: ${(error as Error).message}`);
        await delay(retry, undefined, { signal }).catch(() => {});
      }
    }
  }
  try {
    while (!signal.aborted) {
      try {
        const attached = await list(signal);
        for (const [key, worker] of workers) {
          if (attached.has(key)) continue;
          worker.abort.abort();
          await worker.done;
          workers.delete(key);
        }
        for (const [key, run] of attached) {
          if (signal.aborted || workers.has(key)) continue;
          const abort = new AbortController();
          const done = hold(key, run, AbortSignal.any([signal, abort.signal]));
          workers.set(key, { abort, done });
        }
      } catch (error) {
        if (!signal.aborted) report((error as Error).message);
      }
      await delay(interval, undefined, { signal }).catch(() => {});
    }
  } finally {
    for (const worker of workers.values()) worker.abort.abort();
    await Promise.all([...workers.values()].map(worker => worker.done));
  }
}

async function listApple(binary: string, signal: AbortSignal) {
  const { stdout } = await run(binary, ["list"], 6000, { signal });
  const attached: Attachments = new Map();
  for (const line of stdout.toString().trim().split("\n")) {
    const match = /^(\d+) ([\da-f-]+)$/i.exec(line);
    if (!match) continue;
    const [, id, serial] = match;
    attached.set(`${serial}/${id}`, async signal => {
      signal.throwIfAborted();
      const helper = start(binary, ["hold", serial, id]);
      const abort = () => helper.child.stdin.end();
      signal.addEventListener("abort", abort, { once: true });
      try {
        const { code } = await helper.completed;
        if (!signal.aborted && code !== 64) throw new Error(helper.log() || "Apple USB connection closed.");
      } finally {
        signal.removeEventListener("abort", abort);
        await stop(helper);
      }
    });
  }
  return attached;
}

export async function listAndroidUsb(adb: string, port: number, server: string, signal: AbortSignal, execute = run) {
  const attached: Attachments = new Map();
  const localServer = ["-H", "127.0.0.1", "-P", String(port)];
  const { stdout } = await execute(adb, [...localServer, "devices", "-l"], 5000, { signal });
  for (const line of stdout.toString().split("\n")) {
    const [serial, state, ...properties] = line.trim().split(/\s+/);
    if (state !== "device" || serial.startsWith("emulator-")) continue;
    const id = properties.find(p => /^transport_id:\d+$/.test(p))?.slice(13);
    if (!id) continue;
    const args = [...localServer, "-t", id];
    if (!properties.some(p => p.startsWith("usb:"))) {
      const devicePath = await execute(adb, [...args, "get-devpath"], 3000, { signal }).catch(() => undefined);
      if (!devicePath?.stdout.toString().trim().startsWith("usb:")) continue;
    }
    attached.set(`${serial}/${id}`, signal => keepAndroidUsbAwake(adb, { args, port, serial, host: "127.0.0.1" }, server, signal));
  }
  return attached;
}

export class UsbKeepAwake {
  private identity?: string;
  private abort?: AbortController;
  private done = Promise.resolve();

  constructor(private nativeDirectory: string, private report: Diagnostic) {}

  configure(options?: Options) {
    const identity = options && JSON.stringify(options);
    if (identity === this.identity) return;
    this.identity = identity;
    this.abort?.abort();
    if (!options) return;
    const controller = new AbortController();
    this.abort = controller;
    this.done = this.done.then(async () => {
      if (controller.signal.aborted) return;
      const { adb, ports } = options;
      const helper = path.join(this.nativeDirectory, "deck-apple-usb-awake");
      const server = path.join(this.nativeDirectory, `scrcpy-server-v${SCRCPY_VERSION}`);
      const watch = (name: string, list: (signal: AbortSignal) => Promise<Attachments>) => {
        let last = "";
        return watchUsbAttachments(list, controller.signal, message => {
          if (last !== message) this.report(`USB keep-awake (${name}): ${message}`);
          last = message;
        });
      };
      await Promise.all([
        watch("Apple", signal => listApple(helper, signal)),
        ...ports.map(port => watch(`Android port ${port}`, async signal =>
          await available(adb) ? listAndroidUsb(adb, port, server, signal) : new Map())),
      ]);
    });
  }

  async close() {
    this.configure();
    await this.done;
  }
}
