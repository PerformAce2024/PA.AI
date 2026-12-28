# Knowledge Desk

Internal dashboard for Markdown exports of work conversations. Uploads stay in Postgres, keyword search works without an AI call, and Claude summarizes or answers only from the stored text.

The app lives in this `paAI` directory:

- `backend/` — Django and Django REST Framework
- `frontend/` — Next.js, React, and TypeScript
- `work/` — sample fixture and the optional live smoke script

## Prerequisites

- Python 3.12
- Node.js 20 or newer
- The existing `paAI/.env` values:
  - `NEON_DATABASE_URL`
  - `ANTHROPIC_API_KEY`
  - `ANTHROPIC_MODEL`
  - `DJANGO_SECRET_KEY`
- Network access to Neon and, for summaries and answers, Anthropic

`paAI/.env.example` lists the variable names with empty placeholders. Do not commit `.env`. The frontend never receives API keys or the database URL. It talks to Django through a same-origin `/api` proxy.

The backend prefers Neon’s direct host over the pooled host so migrations, row locks, and the separate test database can be created.

## Install

From `paAI`:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r backend/requirements.txt
cd frontend && npm install && cd ..
```

## Database

```bash
cd backend
python manage.py migrate
```

Automated tests use a separate database named `paai_prototype_test`. Django creates it for the test run and drops it afterward. They do not use the application database as the test database.

## Create an admin user

Public registration is off. Create users in Django admin:

```bash
cd backend
python manage.py createsuperuser
```

Open Django admin from the sidebar after you sign in. That link stays on this site. While developing, the API is also at `http://127.0.0.1:8000/admin/` on the machine running the backend. Add more users there, then add them to a project by username.

## Run

From `paAI`:

```bash
./run_both
```

This starts the API and the frontend. The API process starts the summary worker. Ctrl-C stops the API, the worker, and the frontend. Open `http://localhost:3000`. Sign in, create a project, and upload `work/fixtures/sample-conversation.md`. The worker moves a document from pending to processing, then to completed or failed. Failed documents can be retried from the project page.

`python manage.py process_jobs --once` handles the current queue and exits.

## What the demo covers

1. Import a conversation as `.md`, `.markdown`, `.txt`, pasted text, or a ChatGPT or Claude `.json` export. The app stores it as ordered Markdown.
2. The original Markdown is stored in Postgres, including headings, lists, code, and line breaks.
3. The worker splits the file into passages and asks the selected model for a structured summary.
4. Keyword search returns snippets and line links.
5. A project question retrieves keyword passages and asks the selected model to answer from those passages, with citations.

Markdown summaries and answers use Claude Sonnet 5 through `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL`. Admins and super admins can open Analytics for activity, workload, and estimated token cost.

Search and the stored Markdown stay available when the model is not. Asking returns a clear unavailable state if the API key is missing, and an insufficient-evidence answer when the uploads do not support the question.

## Import cost approval

Preview paste or select files to get a USD estimate before processing. The browser sends the edited drafts to authenticated Django for normalization, project-scoped duplicate checks and local token estimation. The preview endpoint does not persist drafts or call Anthropic. Cancel discards the preview. Only approval creates a project, documents and jobs in this flow.

- POST multipart files to `/api/imports/estimate/` with an existing `project_id` or omit it for a new project. Each file and the combined total include the planned calls, input/output tokens, a heuristic price range and the effect of repeating all job attempts.
- Within 15 minutes, send the same files, signed `quote` and `approve=true` to `/api/projects/{id}/documents/` or `/api/imports/new-project/` with a new project name. A 409 requires a fresh preview. A failed document uses `/api/documents/{id}/retry/estimate/` followed by approval at `/api/documents/{id}/retry/`.
- Run migrations before starting the updated worker. Jobs without matching approvals fail closed and require a fresh retry. Question answering is unchanged.
- The configured Sonnet 5 prices default to $2 input and $10 output per million tokens. Override both `SONNET_INPUT_USD_PER_MILLION` and `SONNET_OUTPUT_USD_PER_MILLION` together when changing pricing. This estimator assumes standard, uncached requests.
- A quote is approximate and does not cap charges. The document page compares approved totals with the cost of returned usage, including failed attempts that returned tokens. Timeouts or parsing errors without usage cannot be priced. Recent successful first-attempt jobs in the same project adjust input and output estimates separately for single-group and merged summaries. Removing a document unlinks its cost records and removes it from calibration.

## Keyword retrieval

Search uses PostgreSQL full-text search over passage text, headings, and summary text. If that finds nothing, the same request falls back to a plain case-insensitive text match. Results can be limited to one project and include the filename, date, snippet, and a link to the source lines.

This is keyword search. It does not embed text and it does not rank by meaning.

## Reviews and deletion

The project owner and the document uploader can approve a summary or save a correction. The original model output stays stored. The screen shows unreviewed AI-generated, approved, or corrected. Owners manage membership. The owner or uploader can delete a document, which removes its passages, summary, review history, and jobs. A job that finishes after that delete does not recreate the document.

## Checks

From `paAI`:

```bash
cd backend
python manage.py check
python manage.py makemigrations --check --dry-run
python manage.py test
cd ../frontend
npm run typecheck
npm run build
```

Optional live smoke test, using a tiny synthetic passage rather than your documents:

```bash
.venv/bin/python work/smoke_anthropic.py
```

## Known limitations

- Users are created in admin. There is no public registration.
- Summaries and answers require the worker or the ask request to reach Claude Sonnet 5. Keyword search does not.
- Very large files are summarized in groups and then merged. They are not silently truncated, but a group can still fail if the model call times out.
- Asking uses the top keyword passages, not every passage in the project.
- Only failed documents can be retried. Reviewers approve a fresh cost estimate before retrying.
- The dev servers are for this prototype. They are not a production deployment.
- The app stores text and sends relevant excerpts as context. It does not train Claude or keep a memory between requests.

## Adding semantic search later

Retrieval goes through `knowledge.retrieval`. `KeywordRetriever` implements `search` and `search_passages`. A later semantic retriever can implement the same two methods and be returned from `get_retriever()`, or a hybrid retriever can call both and merge `Passage` results. Summary generation, citation checks, and the API response can stay as they are. The `retrieval` field should remain `"keyword"` until a real semantic index is in use.
