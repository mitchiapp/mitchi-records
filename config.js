import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { requireValue, safeId } from "./api.js";
import { validateSource } from "./sources.js";
import { RecordsError, validateKeys } from "./errors.js";

const privateFile = {
  noReadWriteForOthers: 0o077,
  maxConfigBytes: 128 * 1024,
};

export function isPrivateFile(info) {
  return (
    info.isFile() &&
    info.uid === process.getuid() &&
    info.nlink === 1 &&
    (info.mode & privateFile.noReadWriteForOthers) === 0
  );
}

export function readConfig(path) {
  let fd;
  let config;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = fstatSync(fd);
    requireValue(
      isPrivateFile(info),
      "Use a regular configuration file owned by the service account with mode 0600 or 0400",
    );
    requireValue(
      info.size <= privateFile.maxConfigBytes,
      "Configuration file exceeds 128 KiB",
    );
    const input = readFileSync(fd, "utf8");
    try {
      config = JSON.parse(input);
    } catch {
      throw new RecordsError("Configuration file contains invalid JSON");
    }
  } catch (error) {
    if (error instanceof RecordsError) throw error;
    throw new RecordsError("Cannot open private configuration file");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  validateKeys(
    config,
    ["workspace", "sources", "stateFile", "pollSeconds", "allowScheduling"],
    "Unknown configuration option",
  );
  safeId(config.workspace);
  requireValue(
    Array.isArray(config.sources) && config.sources.length > 0,
    "Configure at least one source",
  );
  const pollSeconds = config.pollSeconds ?? 60;
  requireValue(
    Number.isInteger(pollSeconds) && pollSeconds >= 15 && pollSeconds <= 3600,
    "Choose pollSeconds between 15 and 3600",
  );
  requireValue(
    config.allowScheduling === undefined ||
      typeof config.allowScheduling === "boolean",
    "Use a boolean for allowScheduling",
  );
  requireValue(
    config.stateFile === undefined ||
      (typeof config.stateFile === "string" &&
        config.stateFile.length &&
        !config.stateFile.includes("\0")),
    "Use a valid stateFile path",
  );
  const stateFile = resolve(
    dirname(path),
    config.stateFile || "private/records.sqlite",
  );
  requireValue(
    stateFile !== resolve(path),
    "Choose a state file separate from the configuration",
  );
  const inputs = new Set();
  const outputs = new Set();
  for (const src of config.sources) {
    const container = validateSource(src);
    const id = src.type + "/" + container;
    requireValue(!inputs.has(id), "Configure each source container once");
    inputs.add(id);
    if (src.alertProject) {
      requireValue(
        !outputs.has(src.alertProject),
        "Configure each alert project once",
      );
      outputs.add(src.alertProject);
    }
  }
  for (const alertProject of outputs) {
    requireValue(
      !inputs.has("asana/" + alertProject),
      "Use a dedicated alert project",
    );
  }
  return { ...config, pollSeconds, stateFile };
}
