import {
  digest,
  draftBody,
  postLink,
  requireValue,
  safeId,
  schedule,
} from "./api.js";
import { RecordsError, safeMessage } from "./errors.js";

export function recordKey(workspace, src, id) {
  return digest(
    "record",
    workspace,
    src.config.type,
    src.container,
    safeId(id),
  );
}

function sourceContent(row) {
  return digest(row.caption, row.title, row.channels, row.media);
}

export async function syncRow(api, db, config, src, row) {
  const key = recordKey(config.workspace, src, row.id);
  const entry = db.get(key) || {};
  const save = () => db.put(key, entry);
  if (row.link && (!entry.id || row.link !== postLink(entry.id)))
    throw new RecordsError(
      "Source already links to a different or untracked post",
    );
  const content = sourceContent(row);
  const requested =
    config.allowScheduling === true &&
    src.config.scheduleStatus &&
    row.status === src.config.scheduleStatus;
  const intention = digest(content, row.date, row.zone);
  if (entry.scheduled) {
    const status =
      intention === entry.scheduled
        ? "Scheduled"
        : "Schedule changed · review in Mitchi";
    await src.write(row, entry.id, status);
    return "unchanged";
  }
  const route = () => "/posts/" + safeId(entry.id);
  // Persist the exact write before sending. Recover its original receipt even if
  // the external row has changed or the previous process lost the HTTP response.
  function rejected(error) {
    return (
      error.status >= 400 &&
      error.status < 500 &&
      ![408, 429].includes(error.status) &&
      error.code !== "IDEMPOTENCY_CONFLICT"
    );
  }
  async function finishDraft() {
    const { body, key: requestKey, fingerprint, method } = entry.pendingDraft;
    let post;
    try {
      post = await api(method === "POST" ? "/posts" : route(), {
        method,
        body,
        key: requestKey,
      });
    } catch (error) {
      if (rejected(error)) {
        delete entry.pendingDraft;
        save();
      }
      throw error;
    }
    requireValue(
      post.state === "draft" &&
        post.projectKey === config.workspace &&
        (!entry.id || post.id === entry.id) &&
        Number.isInteger(post.revision),
      "Unexpected draft receipt",
    );
    entry.id = safeId(post.id);
    entry.revision = post.revision;
    entry.content = fingerprint;
    delete entry.pendingDraft;
    save();
  }
  // Reconcile a prior ambiguous submit before permitting any further action.
  async function confirmApproval() {
    const latest = await src.current(row.id);
    requireValue(
      latest &&
        latest.status === src.config.scheduleStatus &&
        latest.link === row.link &&
        digest(sourceContent(latest), latest.date, latest.zone) === intention,
      "Source approval or content changed before submission",
    );
  }
  async function finishSchedule() {
    const p = entry.pendingSubmit;
    const receipt = await api(route() + "/submit", {
      method: "POST",
      body: p.body,
      key: p.key,
    });
    requireValue(
      receipt.postId === entry.id &&
        receipt.postRevision === entry.revision &&
        receipt.deliveryIds?.length,
      "Unexpected schedule receipt",
    );
    entry.scheduled = p.intention;
    delete entry.pendingSubmit;
    save();
  }
  if (entry.pendingSubmit) {
    if (!requested || entry.pendingSubmit.intention !== intention) {
      const page = await api("/deliveries", {
        query: { projectKey: config.workspace, postId: entry.id, limit: 50 },
      });
      const expected = Date.parse(entry.pendingSubmit.body.schedule.at);
      requireValue(
        page.items?.some(
          (delivery) =>
            delivery.projectKey === config.workspace &&
            delivery.postId === entry.id &&
            !delivery.simulation &&
            Date.parse(delivery.schedule?.at) === expected,
        ),
        "Earlier schedule needs review in Mitchi",
      );
      entry.scheduled = entry.pendingSubmit.intention;
      delete entry.pendingSubmit;
      save();
      await src.write(row, entry.id, "Schedule changed · review in Mitchi");
      return "unchanged";
    }
    await confirmApproval();
    try {
      await finishSchedule();
    } catch (e) {
      if (rejected(e)) {
        delete entry.pendingSubmit;
        save();
      }
      if (e.code !== "VALIDATION_EXPIRED") throw e;
    }
    if (entry.scheduled) {
      await src.write(row, entry.id, "Scheduled");
      return "scheduled";
    }
  }
  if (entry.pendingDraft) await finishDraft();
  let outcome = "unchanged";
  if (entry.content !== content) {
    const body = await draftBody(api, row, config);
    const method = entry.id ? "PATCH" : "POST";
    if (entry.id) body.expectedRevision = entry.revision;
    else body.projectKey = config.workspace;
    entry.pendingDraft = {
      fingerprint: content,
      method,
      body,
      key: digest(
        key,
        method,
        entry.id ? entry.revision : "",
        entry.id ? content : "",
      ),
    };
    save();
    await finishDraft();
    outcome = method === "PATCH" ? "updated" : "created";
  }
  async function submitApprovedSchedule() {
    const when = schedule(row.date, row.zone);
    // Revalidate even an unchanged draft, using the revision last written by this runner.
    // Each validation window gets a fresh token; the exact submit body is checkpointed.
    const validation = await api(route() + "/validate", {
      method: "POST",
      body: { expectedRevision: entry.revision },
      key: digest(
        key,
        "validate",
        entry.revision,
        Math.floor(Date.now() / 60000),
      ),
    });
    requireValue(
      validation.valid &&
        validation.validationToken &&
        validation.postId === entry.id &&
        validation.revision === entry.revision,
      "Draft did not pass validation",
    );
    const body = {
      mode: "schedule",
      expectedRevision: entry.revision,
      validationToken: validation.validationToken,
      schedule: when,
    };
    await confirmApproval();
    entry.pendingSubmit = { intention, body, key: digest(key, "submit", body) };
    save();
    try {
      await finishSchedule();
    } catch (e) {
      if (rejected(e)) {
        delete entry.pendingSubmit;
        save();
      }
      throw e;
    }
  }
  if (requested) {
    try {
      await submitApprovedSchedule();
    } catch (error) {
      await src.write(
        row,
        entry.id,
        entry.pendingSubmit
          ? "Scheduling · check Mitchi"
          : "Draft · check schedule",
      );
      throw error;
    }
    outcome = "scheduled";
  }
  await src.write(row, entry.id, entry.scheduled ? "Scheduled" : "Draft");
  return outcome;
}

const empty = () => ({
  created: 0,
  updated: 0,
  scheduled: 0,
  unchanged: 0,
  alerts: 0,
  errors: 0,
});

export async function tick(api, db, config, sources, log = () => {}) {
  const totals = empty();
  const report = (src, e) => {
    totals.errors++;
    log(src.config.type, safeMessage(e));
  };
  async function page(src, id, read, handle) {
    const cursor = db.get(id);
    try {
      const next = await read(cursor);
      requireValue(Array.isArray(next.items), "Missing provider records");
      for (const raw of next.items) {
        try {
          await handle(raw);
        } catch (e) {
          report(src, e);
        }
      }
      db.put(id, next.next || null);
    } catch (e) {
      // Expired provider pagination tokens can be discarded. Row checkpoints survive a scan restart.
      if (cursor && [400, 422].includes(e.status)) db.put(id, null);
      report(src, e);
    }
  }
  for (const src of sources) {
    const scope = digest(
      config.workspace,
      src.config.type,
      src.container,
      src.config.view,
    );
    await page(
      src,
      "pages_" + scope,
      (cursor) => src.page(cursor),
      async (raw) => {
        const row = src.normalize(raw);
        if (row) totals[await syncRow(api, db, config, src, row)]++;
      },
    );
    if (src.config.type !== "asana" || !src.config.alertProject) continue;
    const alerts = digest(config.workspace, src.config.alertProject);
    const start = db.get("start_" + alerts) || new Date().toISOString();
    db.put("start_" + alerts, start);
    await page(
      src,
      "alerts_" + alerts,
      async (cursor) => {
        const response = await api("/deliveries", {
          query: { projectKey: config.workspace, limit: 50, cursor },
        });
        return { items: response.items, next: response.nextCursor };
      },
      async (d) => {
        if (
          d.projectKey !== config.workspace ||
          d.simulation ||
          !["published", "failed_terminal", "reconnect_required"].includes(
            d.state,
          ) ||
          !(Date.parse(d.updatedAt) >= Date.parse(start))
        )
          return;
        const key = digest("alert", alerts, safeId(d.id));
        const entry = db.get(key);
        if (entry?.state === d.state) return;
        const gid = await src.alert(config.workspace, d, entry);
        db.put(key, { gid, state: d.state });
        totals.alerts++;
      },
    );
  }
  return totals;
}
