# Celiyo CRM connection

Celiyo CRM uses this app as its form builder. A CRM user asks an AI agent for a form; the CRM
creates and edits it here, shows this app's preview, and publishes it. Every submission of such
a form goes back to the CRM, where it becomes a lead with its form response.

## Setting it up

1. Create one secret: `openssl rand -hex 32`.
2. On this server set `CELIYO_CRM_KEY` to it, and `CELIYO_CRM_INTAKE_URL` to
   `https://<the CRM's API host>/api/intake/celiyo-forms/`. `NEXT_PUBLIC_SITE_URL` must already be
   this app's public address; form and preview links are built from it.
3. On the CRM server set `CELIYO_FORMS_KEY` to the same secret (and `CELIYO_FORMS_URL` if this app
   is not at `https://forms.celiyo.com`).
4. Restart both.

Without the key the connection is off: `/api/crm/*` answers 503 and nothing is sent. The preview is
shown in an `<iframe>` inside the CRM, so a proxy in front of this app must not add
`X-Frame-Options` to `/preview/*`.

## Who can call it

`Authorization: Bearer <CELIYO_CRM_KEY>` and `X-CRM-Workspace: <workspace uuid>` on every call. The
key identifies the CRM server, which has already checked its own user's permissions; a browser
never sees it. Each workspace is a separate tenant (`crm-<uuid>`), created on its first call, and
can never read or change another tenant's forms. A form of another workspace answers 404.

## Forms: `/api/crm/forms`

| Call | Does |
| --- | --- |
| `GET /api/crm/forms` | `{forms: [summary]}` |
| `POST /api/crm/forms` `{title, description?, fields}` | Creates a draft |
| `GET /api/crm/forms/{id}` | One form with its `fields` and a `preview_url` |
| `PATCH /api/crm/forms/{id}` `{title?, description?, fields?}` | Changes the draft. `fields` replaces the whole list |
| `POST /api/crm/forms/{id}/publish` | Makes the draft the live version. No new version when nothing changed |
| `POST /api/crm/forms/{id}/archive` `{archived}` | Takes the form offline, or restores it |

All but the list answer `{form}`: `id`, `title`, `description`, `status`
(`draft` / `published` / `archived`), `version` (0 until published), `has_unpublished_changes`,
`question_count`, `public_url`, `created_at`, `updated_at`, `fields`, `preview_url`. Errors are the
public error shape; a wrong definition says where (`fields.2.options: ...`).

`preview_url` shows the current draft to whoever holds it, for 12 hours. It runs in the browser
with the same rules as the real form (`lib/agentic-forms/flow.ts`) and saves nothing.

## Submissions: `POST CELIYO_CRM_INTAKE_URL`

Sent with the same two headers.

```json
{
  "submission_id": "sub_1a2b",
  "submitted_at": "2026-12-22T10:00:00.000Z",
  "form": {"id": "form_9f8e", "name": "Admission enquiry", "page_url": "https://forms.celiyo.com/f/form_9f8e"},
  "answers": [
    {"key": "phone", "question": "Phone number", "type": "phone", "answer": "+91 98765 43210"},
    {"key": "course", "question": "Which courses?", "type": "multi_select", "answer": ["VFX"]}
  ],
  "utm_source": "google"
}
```

Questions are worded as in the version that was answered. Choices are sent as their labels, files
as their name (with a link when `S3_PUBLIC_BASE_URL` is set), and empty answers are left out.
`utm_*` and ad click ids come from the form's address or the page it was opened from.

The row in `crm_deliveries` is written with the submission and closed only by a 2xx answer. Anything
else is retried after 30 seconds, doubling up to 6 hours, for about a week, then marked `failed`
with its last error. The CRM stores a `submission_id` once, so a repeat is harmless.
