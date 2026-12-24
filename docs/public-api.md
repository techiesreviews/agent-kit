# Orbit's public API in the kit

The kit talks to Orbit only through its public REST API (`<origin>/api/public/v1`), in `orbit-client.mjs`; the card
rules sit in `ticket-store.mjs`, and people and agents reach it through `kit ticket`. Orbit Docs pages go through
`doc-store.mjs` and `kit doc`. Orbit's own reference is
`docs/public-api.md` in github.com/coollabsio/orbit, and its full contract is `packages/api/src/generated/openapi.json`
there. This page says which parts the kit uses, and why it leaves the rest out.

Checked on 2026-11-11 against Orbit's source (commit 373126a, "add private projects with member-based access") and,
with read-only calls, against the running Orbit with the kit's own token. The doc routes were checked on 2026-12-17
against Orbit's source (commit fb37900).

## What the kit uses

| Endpoint | Used by |
| --- | --- |
| `GET /me` | `kit doctor` (one short call: connected, token refused, Cloudflare blocked it), `kit ticket setup` |
| `GET /workspaces/{ws}/projects` | the board by its key (`--project`) |
| `GET /workspaces/{ws}/projects/{id}/statuses` | status names (`--status`, `list`, the card's stage) |
| `GET /workspaces/{ws}/projects/{id}/labels` | label names (`--label`, `labels`) |
| `GET /workspaces/{ws}/members` | assignees by name (`--assignee`, `members`, `next-lex`) |
| `GET /workspaces/{ws}/tasks` | `list`, `sub-tasks`, `check`, `import`, `parity` |
| `GET /workspaces/{ws}/tasks/{task}` | every read and every write (each write reads the latest version first) |
| `POST /workspaces/{ws}/tasks` | `create`, `import`, `tidy` (sub-tasks), `kit init --issues` |
| `PATCH /workspaces/{ws}/tasks/{task}` | `update`, `dates`, `repeat`, `next-lex`, `clear-next-lex`, claims, `kit pr` (Done) |
| `DELETE /workspaces/{ws}/tasks/{task}?expected_version=` | `trash` only, with `--lex-said`; never `permanent=true` |
| `GET` and `POST /workspaces/{ws}/tasks/{task}/comments` | `get --comments`, `note`, `comment`, `next-lex`, `tidy`, `kit pr` |
| `GET /workspaces/{ws}/docs` | `kit doc list` (`project_id` only; Orbit returns every doc in one answer) |
| `GET /workspaces/{ws}/docs/{doc}` | `kit doc get`, and `kit doc update` (reads the latest version first) |
| `POST /workspaces/{ws}/docs` | `kit doc create` (`title`, `markdown`, `icon`, `parent_id`; `private` for a root page) |
| `PATCH /workspaces/{ws}/docs/{doc}` | `kit doc update` (`expected_version` with `title`, `markdown`, `icon`; retries once on a conflict, but never over a field someone else changed) |
| `POST /workspaces/{ws}/docs/{doc}/files` | `kit doc upload` (one multipart `file` field; prints the file's url and an image line, or a plain link for other files) |

`kit doc` never deletes: it has no delete, trash, permanent or empty-trash call, and the client has none for docs.
Writes need `ORBIT_ROLE=lead`, take `--dry-run`, refuse text that holds a secret and log one line each, like `kit ticket`.
A doc's web link is `<origin>/docs/<id>` (the API gives no url field).

`repeat` writes the task's `recurrence` field: `{frequency, interval, weekdays, base}`, with `frequency` `daily`,
`weekly`, `monthly` or `yearly`, `interval` 1 to 365, `weekdays` (`mon` to `sun`) only for a weekly rule counted from
the due date, and `base` `due` or `completion`; `null` stops it. Orbit takes it in `PATCH` only (not when it creates a
task), and closing a repeating task (completed or cancelled) makes Orbit create the next one. A card
without a due date counts from the moment the repeat is set. `get` shows it as a "Repeats:" line. An Orbit
from before repeating tasks has no `recurrence` field on its tasks; `repeat` then says Orbit needs an update and sends
nothing. On 2026-11-11 the running Orbit did not have it yet (its source added it that day).

## New since 2026-11-06, and left out

| Endpoint or field | Why the kit leaves it out |
| --- | --- |
| `POST /workspaces/{ws}/projects` (make a board) | It needs a token for all projects; the kit's token covers chosen projects only, and a new board is Lex's choice. |
| `GET /docs/{id}/database`, `POST /docs/{id}/database/query`, `POST /docs/{id}/rows`, `PATCH /docs/{id}/rows/{row}`, `POST /docs/{id}/rows/trash` | Databases in Orbit Docs. `kit doc` writes pages only, and cards are tickets, not database rows. |
| `POST`, `PATCH` and `DELETE /docs/{id}/database/properties` | Changing a database's columns; `DELETE` cannot be undone. Same reason, and not on the running Orbit yet. |
| `POST /exports`, `GET /exports/{id}`, `GET /exports/{id}/download` | A ZIP of the workspace. It needs a token whose only scope is an export scope, so the kit's token cannot use it. |

## Never used

- `DELETE /tasks/{task}?permanent=true` (delete for good): the kit has no permanent delete.
- `DELETE /docs/{doc}`, `DELETE /docs/{doc}/permanent` and `POST /docs/trash/empty`: `kit doc` never deletes a doc.
- The other doc routes (comments, threads, favorites, move, duplicate, lock, restore, versions, search): no kit command needs them yet.
- `POST /integrations/discord/events`: for a Discord bot.

The public API has no task relations, mentions, notifications, attachments or comment edits, so the kit keeps
blockers on a `Blocked by:` line and writes new comments only.
