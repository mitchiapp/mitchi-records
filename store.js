import { DatabaseSync } from "node:sqlite";
import { closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { requireValue } from "./api.js";
import { isPrivateFile } from "./config.js";
import { RecordsError } from "./errors.js";

function checkStatePath(file) {
  const directory = dirname(resolve(file));
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(directory);
    requireValue(
      info.isDirectory() &&
        info.uid === process.getuid() &&
        (info.mode & 0o077) === 0,
      "Use a private SQLite directory owned by the service account with mode 0700",
    );
    const path = join(directory, basename(file));
    for (const database of [path, path + ".lock"]) {
      for (const suffix of ["", "-journal", "-wal", "-shm"]) {
        const info = lstatSync(database + suffix, { throwIfNoEntry: false });
        if (info) {
          requireValue(
            isPrivateFile(info),
            "Use private regular SQLite state and lock files",
          );
        } else if (suffix === "") {
          const fd = openSync(
            database,
            constants.O_CREAT |
              constants.O_EXCL |
              constants.O_WRONLY |
              constants.O_NOFOLLOW,
            0o600,
          );
          closeSync(fd);
        }
      }
    }
    return path;
  } catch (error) {
    if (error instanceof RecordsError) throw error;
    throw new RecordsError("Cannot prepare SQLite state files");
  }
}

export function store(file) {
  const path = file === ":memory:" ? file : checkStatePath(file);
  // The guard's transaction is independent of the durable checkpoints below.
  // The OS releases its lock after a crash, and a competing runner fails at startup.
  let guard;
  let db;
  try {
    guard = new DatabaseSync(path === ":memory:" ? path : path + ".lock", {
      enableLoadExtension: false,
    });
    guard.exec("BEGIN EXCLUSIVE");
    db = new DatabaseSync(path, { enableLoadExtension: false });
    db.exec(
      "PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    const get = db.prepare("SELECT value FROM entries WHERE id=?");
    const put = db.prepare(
      "INSERT OR REPLACE INTO entries(id,value) VALUES (?,?)",
    );
    return {
      get(id) {
        const row = get.get(id);
        return row ? JSON.parse(row.value) : null;
      },
      put(id, value) {
        put.run(id, JSON.stringify(value));
      },
      close() {
        db.close();
        guard.close();
      },
    };
  } catch (error) {
    db?.close();
    guard?.close();
    if (error.errcode === 5 || error.errcode === 6)
      throw new RecordsError("SQLite state is locked by another runner");
    throw new RecordsError("Cannot open SQLite state");
  }
}
