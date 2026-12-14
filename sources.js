import {
  client,
  digest,
  postLink,
  readResponse,
  requireValue,
  safeId,
} from "./api.js";
import { RecordsError, isObject, validateKeys } from "./errors.js";

const bases = {
  notion: "https://api.notion.com/v1",
  airtable: "https://api.airtable.com/v0",
  asana: "https://app.asana.com/api/1.0",
};

function notionValue(property) {
  if (!property) return "";
  const value = property[property.type];
  if (property.type === "rich_text" || property.type === "title")
    return value.map((t) => t.plain_text).join("");
  if (property.type === "select" || property.type === "status")
    return value?.name || "";
  if (property.type === "date") return value?.start || "";
  if (property.type === "multi_select") return value.map((v) => v.name);
  return value;
}

function ids(input) {
  if (!input) return [];
  const list = Array.isArray(input) ? input : String(input).split(",");
  return list.map((id) => safeId(typeof id === "string" ? id.trim() : ""));
}

function asanaCredential(env) {
  if (!env.ASANA_REFRESH_TOKEN) return env.ASANA_TOKEN;
  const { ASANA_CLIENT_ID, ASANA_CLIENT_SECRET, ASANA_REFRESH_TOKEN } = env;
  requireValue(
    ASANA_CLIENT_ID && ASANA_CLIENT_SECRET,
    "Missing Asana OAuth client credentials",
  );
  let cached;
  return async () => {
    if (cached && cached.until > Date.now()) return cached.token;
    let response;
    try {
      response = await fetch("https://app.asana.com/-/oauth_token", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(20000),
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: ASANA_CLIENT_ID,
          client_secret: ASANA_CLIENT_SECRET,
          refresh_token: ASANA_REFRESH_TOKEN,
        }),
      });
    } catch {
      throw new RecordsError("Asana OAuth request failed");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new RecordsError("Asana OAuth " + response.status);
    }
    const auth = await readResponse(response, "Asana OAuth");
    requireValue(
      typeof auth?.access_token === "string" &&
        auth.access_token &&
        Number.isFinite(auth.expires_in) &&
        auth.expires_in > 0,
      "Invalid Asana OAuth response",
    );
    cached = {
      token: auth.access_token,
      until: Date.now() + (auth.expires_in - 60) * 1000,
    };
    return cached.token;
  };
}

const sharedOptions = [
  "type",
  "approved",
  "scheduleStatus",
  "channels",
  "fields",
  "timeZone",
];
const sharedFields = [
  "status",
  "channels",
  "media",
  "timeZone",
  "link",
  "outputStatus",
];
const supported = {
  notion: {
    options: ["dataSource", "statusType"],
    fields: ["caption", "title", "date"],
  },
  airtable: {
    options: ["base", "table", "view", "attachmentMedia"],
    fields: ["caption", "title", "date", "attachments"],
  },
  asana: {
    options: ["project", "alertProject", "alertIdentity"],
    fields: [],
  },
};

const nonemptyString = (value) =>
  typeof value === "string" && value.trim().length > 0;
const own = (object, key) =>
  object && Object.hasOwn(object, key) ? object[key] : undefined;

export function validateSource(c) {
  const provider = own(supported, c?.type);
  requireValue(provider, "Choose notion, airtable or asana as the source type");
  validateKeys(
    c,
    [...sharedOptions, ...provider.options],
    "Unknown source option",
  );
  const f = c.fields;
  validateKeys(
    f,
    [...sharedFields, ...provider.fields],
    "Unknown or missing source field mapping",
  );
  const names = Object.values(f);
  requireValue(
    names.every(nonemptyString) && new Set(names).size === names.length,
    "Use nonempty, distinct input and output fields",
  );
  requireValue(
    nonemptyString(c.approved) && f.status,
    "Set approved and fields.status",
  );
  requireValue(
    c.scheduleStatus === undefined ||
      (nonemptyString(c.scheduleStatus) && c.scheduleStatus !== c.approved),
    "Use separate approval and schedule status values",
  );
  requireValue(
    c.timeZone === undefined || nonemptyString(c.timeZone),
    "Use a valid timeZone",
  );
  requireValue(
    (f.channels && c.channels === undefined) ||
      (!f.channels &&
        Array.isArray(c.channels) &&
        c.channels.length > 0 &&
        c.channels.length <= 30),
    "Configure a channels field or a list of 1 to 30 default channel IDs",
  );
  c.channels?.forEach(safeId);
  if (c.type !== "asana")
    requireValue(f.caption, "Map the source caption field");
  if (c.type === "notion") {
    requireValue(
      c.statusType === undefined || ["select", "status"].includes(c.statusType),
      "Unknown Notion status type",
    );
    return safeId(c.dataSource).replaceAll("-", "").toLowerCase();
  }
  if (c.type === "airtable") {
    safeId(c.view);
    if (f.attachments) {
      requireValue(isObject(c.attachmentMedia), "Map Airtable attachment IDs");
      for (const [attachment, media] of Object.entries(c.attachmentMedia)) {
        safeId(attachment);
        safeId(media);
      }
    } else {
      requireValue(
        c.attachmentMedia === undefined,
        "Configure the Airtable attachments field",
      );
    }
    return safeId(c.base) + "/" + safeId(c.table);
  }
  const project = safeId(c.project);
  requireValue(
    c.alertProject === undefined || safeId(c.alertProject) !== project,
    "Use a separate Asana alert project",
  );
  requireValue(
    c.alertIdentity === undefined ||
      (c.alertProject && ["project", "external"].includes(c.alertIdentity)),
    "Unknown Asana alert identity method or missing alert project",
  );
  for (const [key, value] of Object.entries(f)) {
    if (key !== "status" || value !== "@section") safeId(value);
  }
  if (f.status === "@section") {
    safeId(c.approved);
    if (c.scheduleStatus) safeId(c.scheduleStatus);
  }
  return project;
}

export function source(c, env = process.env, base = bases[c?.type]) {
  const input = validateSource(c);
  const f = c.fields;
  const credentials =
    c.type === "asana"
      ? asanaCredential(env)
      : env[c.type.toUpperCase() + "_TOKEN"];
  const api = client(
    c.type,
    base,
    credentials,
    c.type === "notion" ? { "Notion-Version": "2025-09-03" } : {},
  );
  const model = (id, field, native = {}) => {
    const read = (name) => (name ? field(name) : undefined);
    const status = read(f.status);
    if (
      status !== c.approved &&
      (!c.scheduleStatus || status !== c.scheduleStatus)
    )
      return null;
    const attachments = read(f.attachments) || [];
    requireValue(Array.isArray(attachments), "Unsupported attachments field");
    const mapped = attachments.map((a) => {
      requireValue(
        ["image/jpeg", "image/png", "image/webp"].includes(a.type) &&
          own(c.attachmentMedia, a.id),
        "Airtable attachment requires a mapped Mitchi image",
      );
      return safeId(c.attachmentMedia[a.id]);
    });
    return {
      id: safeId(id),
      status,
      title: native.title ?? (read(f.title) || ""),
      caption: native.caption ?? read(f.caption),
      channels: ids(f.channels ? read(f.channels) : c.channels),
      media: [...ids(read(f.media)), ...mapped],
      date: native.date ?? read(f.date),
      zone: read(f.timeZone) || c.timeZone || "UTC",
      link: read(f.link) || "",
      outputStatus: read(f.outputStatus) || "",
    };
  };
  if (c.type === "notion") {
    const container = safeId(c.dataSource);
    return {
      config: c,
      container,
      api,
      async page(cursor) {
        const type = c.statusType || "status";
        const statuses = [c.approved, c.scheduleStatus]
          .filter(Boolean)
          .map((equals) => ({ property: f.status, [type]: { equals } }));
        const response = await api("/data_sources/" + container + "/query", {
          method: "POST",
          body: {
            page_size: 50,
            filter: statuses.length === 1 ? statuses[0] : { or: statuses },
            ...(cursor ? { start_cursor: cursor } : {}),
          },
        });
        return {
          items: response.results,
          next: response.has_more
            ? requireValue(response.next_cursor, "Missing Notion cursor")
            : null,
        };
      },
      async current(id) {
        const page = await api("/pages/" + safeId(id));
        return page.id === id ? this.normalize(page) : null;
      },
      normalize(page) {
        const parent = page.parent?.data_source_id;
        if (
          page.object !== "page" ||
          page.archived ||
          page.in_trash ||
          typeof parent !== "string" ||
          parent.replaceAll("-", "").toLowerCase() !== input
        )
          return null;
        return model(page.id, (name) =>
          notionValue(own(page.properties, name)),
        );
      },
      async write(row, postId, status) {
        const properties = Object.create(null);
        if (f.link && row.link !== postLink(postId))
          properties[f.link] = { url: postLink(postId) };
        if (f.outputStatus && row.outputStatus !== status)
          properties[f.outputStatus] = {
            rich_text: [{ text: { content: status } }],
          };
        if (Object.keys(properties).length)
          await api("/pages/" + safeId(row.id), {
            method: "PATCH",
            body: { properties },
          });
      },
    };
  }
  if (c.type === "airtable") {
    const path = "/" + input;
    return {
      config: c,
      container: input,
      api,
      async page(cursor) {
        const response = await api(path, {
          query: { view: c.view, pageSize: 50, offset: cursor },
        });
        return { items: response.records, next: response.offset || null };
      },
      async current(id) {
        const result = await api(path, {
          query: {
            view: c.view,
            maxRecords: 1,
            filterByFormula: "RECORD_ID()='" + safeId(id) + "'",
          },
        });
        return result.records?.[0]?.id === id
          ? this.normalize(result.records[0])
          : null;
      },
      normalize(record) {
        return model(record.id, (name) => own(record.fields, name));
      },
      async write(row, postId, status) {
        const fields = Object.create(null);
        if (f.link && row.link !== postLink(postId))
          fields[f.link] = postLink(postId);
        if (f.outputStatus && row.outputStatus !== status)
          fields[f.outputStatus] = status;
        if (Object.keys(fields).length)
          await api(path + "/" + safeId(row.id), {
            method: "PATCH",
            body: { fields },
          });
      },
    };
  }
  const project = input;
  const taskFields =
    "gid,name,notes,due_at,completed,memberships.project.gid,memberships.section.gid,custom_fields.gid,custom_fields.display_value,custom_fields.text_value,custom_fields.enum_value.name";
  return {
    config: c,
    container: project,
    api,
    async page(cursor) {
      const result = await api("/projects/" + project + "/tasks", {
        query: { limit: 50, offset: cursor, opt_fields: taskFields },
      });
      return { items: result.data, next: result.next_page?.offset || null };
    },
    async current(id) {
      const result = await api("/tasks/" + safeId(id), {
        query: { opt_fields: taskFields },
      });
      return result.data?.gid === id ? this.normalize(result.data) : null;
    },
    normalize(task) {
      if (
        task.completed ||
        !task.memberships?.some((m) => m.project?.gid === project) ||
        task.notes?.startsWith("[Mitchi delivery ") ||
        (c.alertProject &&
          task.memberships?.some((m) => m.project?.gid === c.alertProject))
      )
        return null;
      const read = (name) => {
        if (name === "@section")
          return (
            task.memberships?.find((m) => m.project?.gid === project)?.section
              ?.gid || ""
          );
        const field = task.custom_fields?.find((item) => item.gid === name);
        return (
          field?.enum_value?.name ??
          field?.text_value ??
          field?.display_value ??
          ""
        );
      };
      return model(task.gid, read, {
        title: task.name,
        caption: task.notes,
        date: task.due_at || "",
      });
    },
    async write(row, postId, status) {
      const fields = Object.create(null);
      if (f.link && row.link !== postLink(postId))
        fields[f.link] = postLink(postId);
      if (f.outputStatus && row.outputStatus !== status)
        fields[f.outputStatus] = status;
      if (Object.keys(fields).length)
        await api("/tasks/" + safeId(row.id), {
          method: "PUT",
          body: { data: { custom_fields: fields } },
        });
    },
    async alert(workspace, delivery, entry) {
      const project = safeId(c.alertProject);
      const external = "mitchi_" + digest(workspace, project, delivery.id);
      const data = {
        name: "Mitchi delivery · " + delivery.state,
        notes:
          "[Mitchi delivery " +
          safeId(delivery.id) +
          "]\n" +
          postLink(safeId(delivery.postId)) +
          "\nChannel " +
          safeId(delivery.channelId) +
          "\n" +
          delivery.state,
      };
      const marker = data.notes.slice(0, -delivery.state.length);
      const isAlert = (task) =>
        task.notes?.startsWith(marker) &&
        task.name?.startsWith("Mitchi delivery · ");
      if (c.alertIdentity === "project") {
        // Personal tokens cannot use app-scoped external IDs. Reconcile a lost
        // create against the dedicated output project before issuing any write.
        let offset;
        let found;
        for (let page = 0; page < 10; page++) {
          const response = await api("/projects/" + project + "/tasks", {
            query: { limit: 100, offset, opt_fields: "gid,name,notes" },
          });
          for (const task of response.data) {
            if (!isAlert(task)) continue;
            requireValue(!found, "Multiple Asana tasks for the same delivery");
            found = safeId(task.gid);
          }
          offset = response.next_page?.offset;
          if (!offset) break;
        }
        requireValue(
          !offset,
          "Move older alerts out of the Asana project or use OAuth external IDs",
        );
        requireValue(
          !entry?.gid || entry.gid === found,
          "Linked Asana alert was moved or edited",
        );
        if (found) {
          await api("/tasks/" + found, { method: "PUT", body: { data } });
          return found;
        }
        const created = await api("/tasks", {
          method: "POST",
          body: { data: { ...data, projects: [project] } },
        });
        return safeId(created.data.gid);
      }
      // An app-scoped lookup recovers a successful create whose response was lost.
      let existing;
      try {
        const result = await api("/tasks/external:" + external, {
          query: { opt_fields: "gid,name,notes,memberships.project.gid" },
        });
        existing = result.data;
      } catch (error) {
        if (error.status !== 404) throw error;
      }
      if (existing) {
        const gid = safeId(existing.gid);
        requireValue(
          (!entry?.gid || entry.gid === gid) &&
            isAlert(existing) &&
            existing.memberships?.some(
              (membership) => membership.project?.gid === project,
            ),
          "Linked Asana alert was moved or edited",
        );
        await api("/tasks/" + gid, { method: "PUT", body: { data } });
        return gid;
      }
      requireValue(!entry?.gid, "Linked Asana alert was moved or edited");
      const result = await api("/tasks", {
        method: "POST",
        body: {
          data: { ...data, projects: [project], external: { gid: external } },
        },
      });
      return safeId(result.data.gid);
    },
  };
}
