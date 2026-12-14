#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { client, publisherURL, requireValue } from "./api.js";
import { readConfig } from "./config.js";
import { safeMessage } from "./errors.js";
import { source } from "./sources.js";
import { store } from "./store.js";
import { tick } from "./runner.js";

process.umask(0o077);
const usage = "Usage: mitchi-records <config.json> [--check | --once]";

async function run() {
  const [path, option, ...rest] = process.argv.slice(2);
  if ((path === "--help" || path === "-h") && !option) {
    console.log(usage);
    return;
  }
  requireValue(
    path &&
      !path.startsWith("-") &&
      rest.length === 0 &&
      (!option || option === "--check" || option === "--once"),
    usage,
  );
  const config = readConfig(path);
  if (option === "--check") {
    console.log("Configuration is valid");
    return;
  }
  const sources = config.sources.map((settings) => source(settings));
  const api = client("Mitchi", publisherURL, process.env.MITCHI_REST_KEY);
  const db = store(config.stateFile);
  try {
    do {
      const result = await tick(api, db, config, sources, (name, error) =>
        console.error(name + " · " + error),
      );
      console.log(JSON.stringify(result));
      if (option === "--once") {
        if (result.errors) process.exitCode = 1;
        break;
      }
      await delay(config.pollSeconds * 1000);
    } while (true);
  } finally {
    db.close();
  }
}
run().catch((error) => {
  console.error(safeMessage(error));
  process.exitCode = 1;
});
