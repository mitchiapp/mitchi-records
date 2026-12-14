# Mitchi Records

Self-host a connection from a Notion data source, Airtable view or Asana project to one Mitchi workspace. Approved records become unpublished drafts. Edits update drafts using the last revision saved by the runner.

## Set up

1. Use Node.js 24.12 or later on macOS or Linux. Clone this repository and run `npm ci`.
2. Create your configuration with `install -m 600 example.json config.json`. Keep the sources you need, replace all placeholder IDs and set `workspace` to your Mitchi project key.
3. Open **Account → API & MCP** in the intended workspace and create a dedicated REST key with workspace read and draft management. Supply it to the service as `MITCHI_REST_KEY`. Use the channel IDs from that workspace in your source mappings. [Mitchi API & MCP](https://web.mitchi.app/account/connections) · [Publisher API](https://publisher.mitchi.app/v1/docs)
4. Supply the appropriate provider credential through your service manager's secret settings. Run the local configuration check, then start the service.

```sh
node cli.js config.json --check
node cli.js config.json
```

The runner polls automatically. Use `--once` to process one page per source and per alert project with the configured write permissions. `--check` validates configuration without credentials or network calls. To build an installable local archive, run `npm pack` after `npm ci`. Run `npm install -g ./mitchi-records-1.1.0.tgz`, then start the service with `mitchi-records /path/to/config.json`.

After setting the workspace key in `config.json` and supplying the REST key, list connected channel IDs from the checkout.

```sh
node --input-type=module <<'JS'
import { readConfig } from "./config.js";
const { workspace } = readConfig("config.json");
const url = new URL("https://publisher.mitchi.app/v1/channels");
url.searchParams.set("projectKey", workspace);
url.searchParams.set("limit", "100");
let cursor;
do {
  if (cursor) url.searchParams.set("cursor", cursor);
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + process.env.MITCHI_REST_KEY },
    redirect: "error",
  });
  if (!response.ok) throw new Error("Mitchi HTTP " + response.status);
  const page = await response.json();
  console.table(page.items.filter((item) => item.state === "connected")
    .map(({ id, provider }) => ({ id, provider })));
  cursor = page.nextCursor;
} while (cursor);
JS
```

## Source settings

| Source | Access | Field mapping |
| --- | --- | --- |
| Notion | Create an internal connection with read content access and share the database with it. Add update content access for write-back. Supply `NOTION_TOKEN` and set `dataSource` to the data source ID from the database. [Authorization](https://developers.notion.com/guides/get-started/authorization) · [Data sources](https://developers.notion.com/reference/query-a-data-source) | Map a title or rich text property to the caption. Map the approval property and set `statusType` to `select` or `status`. Use a date with time, a URL property for `link` and rich text for `outputStatus`. |
| Airtable | Create a personal access token with `data.records:read` for the chosen base. Add `data.records:write` for write-back. Supply `AIRTABLE_TOKEN` and set `base`, `table` and `view` to their IDs from the selected view URL. [Token setup](https://support.airtable.com/docs/creating-personal-access-tokens) | Map exact field names. Use a text or select field for approval. A date with time or a local ISO date-time string can supply the timestamp. Set the time zone in configuration or use an optional field with an IANA name. |
| Asana | Supply a project member's `ASANA_TOKEN` and set `project` to the source project GID. To refresh an OAuth credential automatically, supply `ASANA_CLIENT_ID`, `ASANA_CLIENT_SECRET` and `ASANA_REFRESH_TOKEN`. [Project tasks](https://developers.asana.com/reference/gettasksforproject) · [OAuth setup](https://developers.asana.com/docs/oauth) | The task name, plain description and due time supply the title, caption and date. For section approval, set `fields.status` to `@section` and `approved` to the section GID. For custom-field approval, use the field GID and the exact approval label or text. Optional write-back uses text custom fields identified by GID. |

Use separate input and output fields. To run without source write-back, omit `fields.link` and `fields.outputStatus`. Set fixed `channels` or map `fields.channels` to a field containing comma-separated channel IDs. Notion and Airtable multiple-select fields also work. The runner checks that channels belong to the chosen workspace and are connected. The implemented targets are Facebook feed, Instagram feed, Threads, X, LinkedIn personal profiles, Bluesky, Slack and Telegram. The destination's permissions and limits apply.

For images, map `fields.media` to a ready Mitchi media library ID. Supported image types are JPEG, PNG and WebP. Use JPEG for Instagram. For an Airtable attachment field, configure `fields.attachments` and map attachment IDs to already uploaded Mitchi image IDs, for example `"attachmentMedia": {"attExample": "mitchiMediaId"}`. A row with an unknown or unsupported attachment is skipped with an error.

## Scheduling and Asana alerts

Scheduling is off by default. To enable it, grant publishing to the Mitchi REST key, set `allowScheduling` to `true` and configure a `scheduleStatus` different from `approved`. Reserve that state for operators authorized to approve the date, content and destinations. The runner validates the draft revision and checks the source approval again before sending the request. The schedule needs a time at least one minute ahead. Use a time-zone name and supply an explicit offset for an ambiguous local time.

After a schedule is accepted, later source edits can flag it for review in the output status field. Use Mitchi to change or cancel accepted schedules. Changes to a draft made directly in Mitchi can trigger a revision conflict on the next source edit.

To generate delivery alerts, set `alertProject` to a separate private Asana output project. For a personal access token, also set `alertIdentity` to `project`. This mode checks up to 1,000 tasks for the delivery reference before it writes. For OAuth, use `external` or omit `alertIdentity`. Give the OAuth app access to read and write tasks in the alert project. Keep generated task references intact so delivery updates can find them. The runner tracks published, failed and reconnect-required outcomes updated after the first alert scan. [Asana external IDs](https://developers.asana.com/docs/custom-external-data)

## Operation

The default polling interval is 60 seconds. Each pass handles up to 50 rows per input source and 50 deliveries per alert project. The next pass continues from the saved cursor. Use `pollSeconds` to adjust the interval for your API quotas. Output contains counts and short diagnostics.

Run a single instance per source container and workspace. Keep the SQLite state and its adjacent lock file on private persistent local storage. The default path is `private/records.sqlite` next to the config file. The runner requires a state directory owned by the service user with mode `0700` and private files. Back up the state with the service stopped and restore it when replacing the service. The database can contain draft content, resource IDs and short-lived validation tokens for pending submissions. Keep credentials in the service environment. Restrict access to the configuration, logs, state and backups.

To disconnect, stop the service and revoke the Mitchi key and provider credentials. Run `npm test` for local mocked HTTP contract and security checks. [Security reporting](SECURITY.md)
