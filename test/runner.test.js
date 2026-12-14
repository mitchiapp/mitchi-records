import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, schedule, digest } from "../api.js";
import { source } from "../sources.js";
import { store } from "../store.js";
import { tick } from "../runner.js";
import { samples, simulatedSources, server } from "./fixtures.js";

const tokens = {
  NOTION_TOKEN: "fake_notion",
  AIRTABLE_TOKEN: "fake_airtable",
  ASANA_TOKEN: "fake_asana",
};
const config = { workspace: "work", allowScheduling: false };

async function setup(t) {
  const fixture = samples("chan", "example");
  const providers = await simulatedSources(fixture.rows);
  const requests = [],
    posts = [],
    receipts = new Map();
  const controls = {
    state: "connected",
    loseNext: false,
    loseSubmit: false,
    deliveries: [],
  };
  const mitchi = await server(({ method, url, body, headers }) => {
    const path = url.pathname;
    requests.push({ method, path, body, headers });
    assert.equal(headers.authorization, "Bearer fake_mitchi");
    if (path === "/channels/chan" && method === "GET")
      return {
        data: {
          id: "chan",
          provider: "facebook",
          state: controls.state,
          projectKey: "work",
        },
      };
    if (path === "/media/image" && method === "GET")
      return {
        data: {
          id: "image",
          state: "ready",
          projectKey: "work",
          contentType: "image/jpeg",
        },
      };
    if (path === "/deliveries") {
      assert.equal(url.searchParams.get("projectKey"), "work");
      return { data: { items: controls.deliveries, nextCursor: null } };
    }
    const key = headers["idempotency-key"];
    assert.match(key, /^[\w-]{16,128}$/);
    if (receipts.has(key)) {
      assert.deepEqual(receipts.get(key).body, body);
      return { data: receipts.get(key).data };
    }
    const post = posts.find((p) => path.split("/")[2] === p.id);
    let data;
    if (path === "/posts" && method === "POST") {
      assert.equal(body.projectKey, "work");
      assert.equal(body.targets[0].settings.placement, "feed");
      data = {
        id: "post" + posts.length,
        revision: 1,
        state: "draft",
        ...body,
      };
      posts.push(data);
    } else if (!post || body.expectedRevision !== post.revision) {
      return { status: 409, data: { code: "REVISION_CONFLICT" } };
    } else if (method === "PATCH") {
      Object.assign(post, body, { revision: post.revision + 1 });
      data = post;
    } else if (path.endsWith("/validate")) {
      data = {
        valid: true,
        postId: post.id,
        revision: post.revision,
        validationToken: "private",
      };
    } else if (path.endsWith("/submit")) {
      assert.equal(body.mode, "schedule");
      assert.equal(body.validationToken, "private");
      data = {
        id: "sub",
        postId: post.id,
        postRevision: post.revision,
        deliveryIds: ["d1"],
      };
    } else {
      return { status: 404, data: {} };
    }
    receipts.set(key, { body, data: structuredClone(data) });
    if (
      controls.loseNext ||
      (controls.loseSubmit && path.endsWith("/submit"))
    ) {
      controls.loseNext = false;
      controls.loseSubmit = false;
      return { status: 503, data: {} };
    }
    return { data };
  });
  const api = client("Mitchi", mitchi.base, "fake_mitchi");
  const sources = fixture.config.map((c) => source(c, tokens, providers.base));
  const db = store(":memory:");
  t.after(async () => {
    db.close();
    await Promise.all([mitchi.close(), providers.close()]);
    assert.deepEqual(mitchi.errors, []);
    assert.deepEqual(providers.errors, []);
  });
  const run = (input = sources, settings = config, state = db) =>
    tick(api, state, settings, input);
  return {
    fixture,
    providers,
    requests,
    posts,
    controls,
    sources,
    run,
    api,
    db,
  };
}

test("all three source API contracts, stable post IDs, source edits and write-back replay", async (t) => {
  const { fixture, providers, requests, posts, run } = await setup(t);
  assert.equal((await run()).created, 3);
  assert.equal((await run()).unchanged, 3);
  assert.equal(posts.length, 3);
  assert.equal(providers.calls.filter((r) => r.method === "PATCH").length, 2);
  assert.equal(requests.filter((r) => r.method !== "GET").length, 3);
  assert.equal(providers.calls[0].headers["notion-version"], "2025-09-03");
  assert.deepEqual(providers.calls[0].body.filter.or[0], {
    property: "Approval",
    status: { equals: "Approved" },
  });
  assert.equal(
    providers.calls.find((r) => r.path.endsWith("tblRecords")).query.view,
    "viwApproved",
  );
  assert.match(
    providers.calls.find((r) => r.path.endsWith("/tasks")).query.opt_fields,
    /custom_fields.gid/,
  );
  fixture.rows.notion.properties.Caption.rich_text[0].plain_text =
    "New Notion text";
  fixture.rows.airtable.fields.Caption = "New Airtable text";
  fixture.rows.asana.notes = "New Asana text";
  assert.equal((await run()).updated, 3);
  assert.deepEqual(
    posts.map((p) => p.sharedContent.segments[0].text),
    ["New Notion text", "New Airtable text", "New Asana text"],
  );
  assert.ok(posts.every((p) => p.revision === 2));
  assert.deepEqual(
    providers.calls
      .filter((r) => r.method === "PATCH")
      .map((r) => r.headers.authorization),
    ["Bearer fake_notion", "Bearer fake_airtable"],
  );
  assert.equal(requests.filter((r) => r.path.endsWith("/submit")).length, 0);
});

test("recovery replays an identical create before applying a later edit after restart", async (t) => {
  const { fixture, run, sources, requests, posts, controls } = await setup(t);
  const dir = mkdtempSync(join(tmpdir(), "mitchi-records-test-"));
  const file = join(dir, "state.sqlite");
  let state = store(file);
  t.after(() => {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.throws(() => store(file), /locked/);
  controls.loseNext = true;
  assert.equal((await run([sources[0]], config, state)).errors, 1);
  state.close();
  state = store(file);
  fixture.rows.notion.properties.Caption.rich_text[0].plain_text =
    "Edited while offline";
  assert.equal((await run([sources[0]], config, state)).updated, 1);
  assert.equal(posts.length, 1);
  const creates = requests.filter((r) => r.path === "/posts");
  assert.equal(
    creates[0].headers["idempotency-key"],
    creates[1].headers["idempotency-key"],
  );
  assert.deepEqual(creates[0].body, creates[1].body);
  assert.equal(posts[0].sharedContent.segments[0].text, "Edited while offline");
});

test("unapproved rows, completed tasks, wrong workspace, disconnected channels and stale revisions", async (t) => {
  const { fixture, run, sources, posts, controls } = await setup(t);
  fixture.rows.notion.properties.Approval.status.name = "In review";
  fixture.rows.asana.completed = true;
  controls.state = "reconnect_required";
  assert.equal((await run()).errors, 1);
  assert.equal(posts.length, 0);
  controls.state = "connected";
  assert.equal((await run(sources, { workspace: "other" })).errors, 1);
  assert.equal((await run()).created, 1);
  posts[0].revision++;
  fixture.rows.airtable.fields.Caption = "Overlapping edit";
  assert.equal((await run()).errors, 1);
  assert.equal(posts[0].sharedContent.segments[0].text, fixture.caption);
  assert.equal(posts.length, 1);
});

test("Airtable attachment IDs map to ready Mitchi media, unknown attachments block the row", async (t) => {
  const { fixture, sources, run, posts } = await setup(t);
  const c = sources[1].config;
  c.fields.attachments = "Photos";
  c.attachmentMedia = { att1: "image" };
  fixture.rows.airtable.fields.Photos = [
    { id: "att2", type: "image/jpeg", url: "https://example.invalid/expires" },
  ];
  assert.equal((await run([sources[1]])).errors, 1);
  fixture.rows.airtable.fields.Photos[0].id = "att1";
  assert.equal((await run([sources[1]])).created, 1);
  assert.deepEqual(posts[0].sharedContent.segments[0].media, [
    { mediaId: "image" },
  ]);
});

test("only explicit scheduling uses the final source date, rejects ambiguous times and protects a submitted record", async (t) => {
  const { fixture, sources, run, requests, posts } = await setup(t);
  const src = sources[1];
  fixture.rows.airtable.fields.Approval = "Schedule";
  assert.equal((await run([src])).created, 1);
  fixture.rows.airtable.fields.Publish = "2090-07-10T11:25:00";
  assert.equal(
    (await run([src], { ...config, allowScheduling: true })).scheduled,
    1,
  );
  const submissions = requests.filter((r) => r.path.endsWith("/submit"));
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0].body.schedule, {
    at: "2090-07-10T11:25:00-04:00",
    timeZone: "America/New_York",
  });
  fixture.rows.airtable.fields.Publish = "2090-07-11T12:00:00";
  assert.equal(
    (await run([src], { ...config, allowScheduling: true })).unchanged,
    1,
  );
  assert.equal(requests.filter((r) => r.path.endsWith("/submit")).length, 1);
  assert.match(fixture.rows.airtable.fields["Mitchi status"], /review/);
  assert.equal(posts.length, 1);
  assert.throws(
    () => schedule("2090-03-12T02:30:00", "America/New_York"),
    /ambiguous/,
  );
  assert.throws(
    () => schedule("2090-11-05T01:30:00", "America/New_York"),
    /ambiguous/,
  );
  assert.deepEqual(schedule("2090-11-05T01:30:00-05:00", "America/New_York"), {
    at: "2090-11-05T01:30:00-05:00",
    timeZone: "America/New_York",
  });
  assert.throws(() => schedule("2090-07-10", "America/New_York"), /time/);
});

test("an approval withdrawn between listing and validation cannot schedule", async (t) => {
  const { fixture, sources, run, requests } = await setup(t);
  fixture.rows.airtable.fields.Approval = "Schedule";
  sources[1].current = async () => null;
  assert.equal(
    (await run([sources[1]], { ...config, allowScheduling: true })).errors,
    1,
  );
  assert.equal(requests.filter((r) => r.path.endsWith("/submit")).length, 0);
});

test("a withdrawn schedule is reconciled only with a matching delivery in the workspace", async (t) => {
  const { fixture, sources, run, requests, controls } = await setup(t);
  const src = sources[1];
  fixture.rows.airtable.fields.Approval = "Schedule";
  controls.loseSubmit = true;
  assert.equal(
    (await run([src], { ...config, allowScheduling: true })).errors,
    1,
  );
  const submit = requests.find((request) => request.path.endsWith("/submit"));
  fixture.rows.airtable.fields.Approval = "Approved";
  controls.deliveries = [
    { projectKey: "other", postId: "post0", schedule: submit.body.schedule },
    {
      projectKey: "work",
      postId: "post0",
      schedule: { at: "2090-06-02T10:30:00Z" },
    },
  ];
  assert.equal((await run([src])).errors, 1);
  controls.deliveries.push({
    projectKey: "work",
    postId: "post0",
    schedule: submit.body.schedule,
  });
  assert.equal((await run([src])).unchanged, 1);
  assert.equal(
    requests.filter((request) => request.path.endsWith("/submit")).length,
    1,
  );
  assert.match(fixture.rows.airtable.fields["Mitchi status"], /review/);
});

test("stored provider pagination resumes at bounded pages for Notion, Airtable, and Asana", async (t) => {
  const fixture = samples("chan", "page");
  const seen = [];
  const external = await server(({ url, body }) => {
    if (url.pathname.includes("data_sources")) {
      seen.push(body.start_cursor || "first");
      return {
        data: {
          results: [],
          has_more: !body.start_cursor,
          next_cursor: body.start_cursor ? null : "n2",
        },
      };
    }
    const cursor = url.searchParams.get("offset");
    seen.push(cursor || "first");
    return url.pathname.startsWith("/app")
      ? { data: { records: [], offset: cursor ? null : "a2" } }
      : { data: { data: [], next_page: cursor ? null : { offset: "s2" } } };
  });
  const db = store(":memory:");
  t.after(async () => {
    db.close();
    await external.close();
  });
  const sources = fixture.config.map((c) => source(c, tokens, external.base));
  for (let i = 0; i < 3; i++)
    assert.equal((await tick(null, db, config, sources)).errors, 0);
  assert.deepEqual(seen, [
    "first",
    "first",
    "first",
    "n2",
    "a2",
    "s2",
    "first",
    "first",
    "first",
  ]);
});

test("one Asana follow-up per terminal delivery, OAuth external ID recovers lost reply and alert tasks never feed drafts", async (t) => {
  const fixture = samples("chan", "alert");
  const c = { ...fixture.config[2], alertProject: "999" };
  const tasks = new Map(),
    created = [],
    updated = [];
  let lost = true;
  const local = await server(({ url, method, body }) => {
    if (url.pathname === "/projects/123/tasks")
      return {
        data: {
          data: [
            {
              ...fixture.rows.asana,
              memberships: [{ project: { gid: "999" } }],
            },
            { ...fixture.rows.asana, notes: "[Mitchi delivery d1]\nGenerated" },
          ],
        },
      };
    if (url.pathname.startsWith("/tasks/external:")) {
      const external = url.pathname.split(":")[1];
      return tasks.has(external)
        ? { data: { data: tasks.get(external) } }
        : { status: 404, data: {} };
    }
    if (method === "POST" && url.pathname === "/tasks") {
      const external = body.data.external.gid;
      assert.equal(tasks.has(external), false);
      const task = {
        gid: "task" + tasks.size,
        ...body.data,
        memberships: [{ project: { gid: "999" } }],
      };
      tasks.set(external, task);
      created.push(task);
      if (lost) {
        lost = false;
        return { status: 503, data: {} };
      }
      return { data: { data: task } };
    }
    if (method === "PUT") {
      updated.push({ path: url.pathname, data: body.data });
      return { data: { data: body.data } };
    }
    return { status: 404, data: {} };
  });
  const db = store(":memory:");
  t.after(async () => {
    db.close();
    await local.close();
    assert.equal(local.errors.length, 0);
  });
  const src = source(c, tokens, local.base);
  const d = {
    id: "one",
    projectKey: "work",
    postId: "p",
    channelId: "chan",
    updatedAt: "2090-01-01T00:00:00Z",
    state: "published",
  };
  const rows = [
    d,
    { ...d, id: "two", state: "failed_terminal" },
    { ...d, id: "three", simulation: true },
    { ...d, id: "four", state: "queued" },
    { ...d, id: "five", updatedAt: "2001-01-01T00:00:00Z" },
    { ...d, id: "outside", projectKey: "another-workspace" },
  ];
  const mitchi = await server(({ url }) => {
    assert.equal(url.pathname, "/deliveries");
    assert.equal(url.searchParams.get("projectKey"), "work");
    return { data: { items: rows, nextCursor: null } };
  });
  t.after(async () => mitchi.close());
  const api = client("Mitchi", mitchi.base, "fixture");
  assert.deepEqual(await tick(api, db, config, [src]), {
    created: 0,
    updated: 0,
    scheduled: 0,
    unchanged: 0,
    alerts: 1,
    errors: 1,
  });
  assert.equal((await tick(api, db, config, [src])).alerts, 1);
  assert.equal((await tick(api, db, config, [src])).alerts, 0);
  rows[1].state = "reconnect_required";
  assert.equal((await tick(api, db, config, [src])).alerts, 1);
  assert.equal(created.length, 2);
  assert.equal(updated.length, 2);
  const linked = created.find((task) => task.gid === "task0");
  linked.memberships[0].project.gid = "different-project";
  await assert.rejects(
    src.alert("work", { ...d, state: "failed_terminal" }, { gid: "task0" }),
    /moved or edited/,
  );
  assert.equal(updated.length, 2);
  assert.deepEqual(created[0].projects, ["999"]);
  assert.match(updated[1].data.notes, /web.mitchi.app\/posts\/p/);
  assert.equal(
    created[0].external.gid,
    "mitchi_" + digest("work", "999", "one"),
  );
});

test("Asana personal tokens reconcile paginated alerts without app-scoped fields", async (t) => {
  const fixture = samples("chan", "alert");
  const cfg = {
    ...fixture.config[2],
    alertProject: "999",
    alertIdentity: "project",
  };
  const delivery = {
    id: "del",
    postId: "post",
    channelId: "chan",
    state: "failed_terminal",
  };
  const tasks = [];
  let writes = 0;
  const local = await server(({ url, method, body }) => {
    if (method === "GET" && url.pathname === "/projects/999/tasks") {
      if (!url.searchParams.has("offset"))
        return {
          data: {
            data: [{ gid: "wrong", name: "Personal task", notes: "Other" }],
            next_page: { offset: "second" },
          },
        };
      return { data: { data: tasks } };
    }
    if (method === "POST" && url.pathname === "/tasks") {
      assert.deepEqual(body.data.projects, ["999"]);
      assert.equal(body.data.external, undefined);
      tasks.push({ ...body.data, gid: "generated" });
      return { status: 503, data: {} };
    }
    if (method === "PUT" && url.pathname === "/tasks/generated") {
      writes++;
      Object.assign(tasks[0], body.data);
      return { data: { data: tasks[0] } };
    }
    return { status: 404, data: {} };
  });
  t.after(async () => {
    await local.close();
    assert.equal(local.errors.length, 0);
  });
  const src = source(cfg, tokens, local.base);
  await assert.rejects(src.alert("work", delivery, null));
  assert.equal(await src.alert("work", delivery, null), "generated");
  assert.equal(
    await src.alert(
      "work",
      { ...delivery, state: "published" },
      { gid: "generated" },
    ),
    "generated",
  );
  assert.ok(tasks[0].name.includes("published"));
  assert.equal(src.normalize(tasks[0]), null);
  tasks.push({ ...tasks[0], gid: "duplicate" });
  await assert.rejects(src.alert("work", delivery, null), /Multiple Asana/);
  tasks.length = 0;
  await assert.rejects(
    src.alert("work", delivery, { gid: "generated" }),
    /moved or edited/,
  );
  assert.equal(writes, 2);
});
