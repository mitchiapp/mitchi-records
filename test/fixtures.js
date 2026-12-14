import { createServer } from "node:http";
import { once } from "node:events";

export async function server(handler) {
  const errors = [];
  const s = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
      const result = await handler({
        method: req.method,
        url: new URL(req.url, "http://localhost"),
        headers: req.headers,
        body,
      });
      res.writeHead(result.status || 200, {
        "Content-Type": "application/json",
      });
      res.end(result.status === 204 ? undefined : JSON.stringify(result.data));
    } catch (e) {
      errors.push(e);
      res.writeHead(500);
      res.end("{}");
    }
  });
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return {
    base: "http://127.0.0.1:" + s.address().port,
    errors,
    close: () => new Promise((resolve) => s.close(resolve)),
  };
}

export function samples(channel, marker) {
  const shared = {
    approved: "Approved",
    scheduleStatus: "Schedule",
    channels: [channel],
    timeZone: "America/New_York",
  };
  const config = [
    {
      ...shared,
      type: "notion",
      dataSource: "notionSource",
      fields: {
        status: "Approval",
        caption: "Caption",
        title: "Name",
        date: "Publish",
        link: "Mitchi link",
        outputStatus: "Mitchi status",
      },
    },
    {
      ...shared,
      type: "airtable",
      base: "appRecords",
      table: "tblRecords",
      view: "viwApproved",
      fields: {
        status: "Approval",
        caption: "Caption",
        title: "Name",
        date: "Publish",
        link: "Mitchi link",
        outputStatus: "Mitchi status",
      },
    },
    { ...shared, type: "asana", project: "123", fields: { status: "456" } },
  ];
  const prop = (type, value) => ({ type, [type]: value });
  const text = (type, value) => prop(type, [{ plain_text: value }]);
  const caption = "Private integration verification " + marker;
  const title = "Mitchi records verification " + marker;
  const date = "2090-06-01T10:30:00";
  const rows = {
    notion: {
      object: "page",
      parent: { data_source_id: "notionSource" },
      id: "notion_" + marker,
      properties: {
        Approval: prop("status", { name: "Approved" }),
        Caption: text("rich_text", caption),
        Name: text("title", title),
        Publish: prop("date", { start: date }),
      },
    },
    airtable: {
      id: "airtable_" + marker,
      fields: {
        Approval: "Approved",
        Caption: caption,
        Name: title,
        Publish: date,
      },
    },
    asana: {
      gid: "asana_" + marker,
      name: title,
      notes: caption,
      due_at: "2090-06-01T14:30:00Z",
      memberships: [{ project: { gid: "123" } }],
      custom_fields: [{ gid: "456", enum_value: { name: "Approved" } }],
    },
  };
  return { config, rows, caption, title, date };
}

export async function simulatedSources(rows) {
  const calls = [];
  const app = await server(({ method, url, headers, body }) => {
    const path = url.pathname;
    calls.push({
      method,
      path,
      query: Object.fromEntries(url.searchParams),
      headers,
      body,
    });
    if (method === "POST" && path === "/data_sources/notionSource/query")
      return { data: { results: [rows.notion], has_more: false } };
    if (method === "GET" && path === "/appRecords/tblRecords")
      return { data: { records: [rows.airtable] } };
    if (method === "GET" && path === "/projects/123/tasks")
      return { data: { data: [rows.asana], next_page: null } };
    if (method === "PATCH" && path === "/pages/" + rows.notion.id) {
      for (const [name, p] of Object.entries(body.properties)) {
        rows.notion.properties[name] = p.url
          ? { type: "url", url: p.url }
          : {
              type: "rich_text",
              rich_text: p.rich_text.map((t) => ({
                plain_text: t.text.content,
              })),
            };
      }
      return { data: rows.notion };
    }
    if (
      method === "PATCH" &&
      path === "/appRecords/tblRecords/" + rows.airtable.id
    ) {
      Object.assign(rows.airtable.fields, body.fields);
      return { data: rows.airtable };
    }
    return { status: 404, data: {} };
  });
  return { ...app, calls };
}
