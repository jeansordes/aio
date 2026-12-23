import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type EngineKeys = { eventKey: string; signingKey: string; redisPassword: string };

const HEX_KEY = /^(?:[0-9a-f]{2}){16,}$/;

/** Creates a directory readable by its owner only, tightening an existing one. */
export function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

const newKey = () => randomBytes(32).toString("hex");

/** Writes a private temporary file, then atomically moves it into place with `place`. */
function writeKeys(file: string, keys: Partial<EngineKeys>, place: (from: string, to: string) => void): void {
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(temporary, `${JSON.stringify(keys)}\n`, { mode: 0o600, flag: "wx" });
  try {
    place(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function readKeys(file: string): Partial<EngineKeys> {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as Partial<EngineKeys> | null) ?? {};
  } catch {
    return {};
  }
}

/** Generates the keys and the Redis password once, then always returns the stored ones. */
export function ensureKeys(dataDir: string): EngineKeys {
  const file = join(privateDir(dataDir), "keys.json");
  try {
    // A hard link never overwrites: a concurrent or earlier call wins.
    writeKeys(file, { eventKey: newKey(), signingKey: newKey(), redisPassword: newKey() }, linkSync);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  chmodSync(file, 0o600);
  let stored = readKeys(file);
  const valid = (key: unknown) => typeof key === "string" && HEX_KEY.test(key);
  // Files written before Redis had a password get one, keeping their other keys.
  if (valid(stored.eventKey) && valid(stored.signingKey) && stored.redisPassword === undefined) {
    writeKeys(file, { ...stored, redisPassword: newKey() }, renameSync);
    stored = readKeys(file);
  }
  const { eventKey, signingKey, redisPassword } = stored;
  if (!valid(eventKey) || !valid(signingKey) || !valid(redisPassword)) {
    throw new Error(`Invalid engine keys in ${file}. Fix the file, or delete it to generate new keys.`);
  }
  return { eventKey: eventKey!, signingKey: signingKey!, redisPassword: redisPassword! };
}
