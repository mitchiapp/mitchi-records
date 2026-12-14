import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { client, publisherURL } from "../api.js";
import { readConfig } from "../config.js";
import { source } from "../sources.js";
import { store } from "../store.js";
import { samples } from "./fixtures.js";

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "mitchi-records-private-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("offline configuration validation needs no secrets and creates no state", async (t) => {
  const dir = temporary(t);
  const config = join(dir, "config.json");
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  const example = readFileSync(new URL("../example.json", import.meta.url));
  writeFileSync(config, example, { mode: 0o600 });
  const exec = promisify(execFile);
  const result = await exec(process.execPath, [cli, config, "--check"], {
    env: {},
  });
  assert.equal(result.stdout.trim(), "Configuration is valid");
  assert.equal(existsSync(join(dir, "private")), false);

  writeFileSync(
    config,
    example
      .toString()
      .replace('"pollSeconds": 60', '"secret": "CONFIG_FIXTURE_VALUE"'),
  );
  await assert.rejects(
    exec(process.execPath, [cli, config, "--check"], { env: {} }),
    (error) =>
      error.stderr.includes("Unknown configuration option") &&
      !error.stderr.includes("CONFIG_FIXTURE_VALUE"),
  );
});

test("configuration must be private, regular and owned by the service account", (t) => {
  const dir = temporary(t);
  const config = join(dir, "config.json");
  const linked = join(dir, "linked.json");
  writeFileSync(config, "{}", { mode: 0o644 });
  chmodSync(config, 0o644);
  assert.throws(() => readConfig(config), /configuration file owned/);
  chmodSync(config, 0o600);
  symlinkSync(config, linked);
  assert.throws(
    () => readConfig(linked),
    /Cannot open private configuration file/,
  );
  linkSync(config, join(dir, "hardlink.json"));
  assert.throws(() => readConfig(config), /configuration file owned/);
});

test("SQLite state and sidecars require a private directory and regular private files", (t) => {
  const dir = temporary(t);
  const dataDir = join(dir, "state");
  const state = join(dataDir, "records.sqlite");
  const db = store(state);
  db.put("fixture", { text: "synthetic state" });
  db.close();
  assert.equal(statSync(dataDir).mode & 0o777, 0o700);
  assert.equal(statSync(state).mode & 0o777, 0o600);
  assert.equal(statSync(state + ".lock").mode & 0o777, 0o600);

  const another = join(dir, "another");
  mkdirSync(another, { mode: 0o700 });
  symlinkSync(dataDir, join(another, "linked"));
  assert.throws(
    () => store(join(another, "linked", "records.sqlite")),
    /private SQLite directory/,
  );
  const outside = join(dir, "outside");
  writeFileSync(outside, "untouched", { mode: 0o600 });
  symlinkSync(outside, state + "-journal");
  assert.throws(() => store(state), /private regular SQLite/);
  assert.equal(readFileSync(outside, "utf8"), "untouched");
  chmodSync(dataDir, 0o755);
  assert.throws(() => store(state), /private SQLite directory/);
});

test("API rejects invalid routes and redirects and reports only trusted diagnostic codes", async (t) => {
  const replies = [
    Response.redirect("https://example.invalid", 302),
    new Response(JSON.stringify({ code: "PRIVATE_RECORD_VALUE" }), {
      status: 409,
    }),
    new Response(JSON.stringify({ code: "REVISION_CONFLICT" }), {
      status: 409,
    }),
    new Response("PRIVATE_RECORD_VALUE", { status: 200 }),
  ];
  const request = t.mock.method(globalThis, "fetch", async () => {
    const response = replies.shift();
    if (response.status === 302) throw new TypeError("Redirected response");
    return response;
  });
  const api = client("Mitchi", publisherURL, "fixture");
  await assert.rejects(api("/not a route"), /Invalid API route/);
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(api("/posts"), /^Error: Mitchi request failed$/);
  assert.equal(
    request.mock.calls[0].arguments[0].href,
    "https://api.mitchi.app/v1/posts",
  );
  assert.equal(request.mock.calls[0].arguments[1].redirect, "error");
  await assert.rejects(api("/posts"), /^Error: Mitchi 409$/);
  await assert.rejects(api("/posts"), /^Error: Mitchi 409 REVISION_CONFLICT$/);
  await assert.rejects(api("/posts"), /^Error: Mitchi returned invalid JSON$/);
});

test("source normalization requires Notion data source and Asana project membership", () => {
  const fixture = samples("channel", "scope");
  const env = { NOTION_TOKEN: "fixture", ASANA_TOKEN: "fixture" };
  const notion = source(fixture.config[0], env);
  const asana = source(fixture.config[2], env);
  assert.ok(notion.normalize(fixture.rows.notion));
  assert.ok(asana.normalize(fixture.rows.asana));
  fixture.rows.notion.parent.data_source_id = "different";
  fixture.rows.asana.memberships[0].project.gid = "different";
  assert.equal(notion.normalize(fixture.rows.notion), null);
  assert.equal(asana.normalize(fixture.rows.asana), null);
});
