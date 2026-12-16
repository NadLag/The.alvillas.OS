import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";

export async function privatePacket(directory: string) {
  const folder = await realpath(directory);
  async function read(name: string) {
    if (!/^[A-Za-z0-9_-]+\.(?:csv|json)$/u.test(name)) throw new Error();
    const path = resolve(folder, name);
    if (await realpath(path) !== path) throw new Error();
    const handle = await open(path, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error();
      return await handle.readFile();
    } finally { await handle.close(); }
  }
  async function json(name: string): Promise<unknown> {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await read(name)));
  }
  return { read, json };
}
