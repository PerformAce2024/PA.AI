"use client";

import { DragEvent, Suspense, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useOrganizationScope } from "@/components/Shell";
import { CostOverview, FileCost, useEstimate, usd } from "@/components/ImportCost";
import { ApiError, errorText, projects, uploadDocuments } from "@/lib/api";
import { MAX_IMPORT_BYTES, MAX_IMPORT_FILES, prepareImport, type PreparedConversation } from "@/lib/conversation";
import type { Project } from "@/lib/types";

const NEW_PROJECT = "new";
const EDITOR_LIMIT = 24_000;

type Draft = PreparedConversation & { id: string; editing: boolean };

export default function UploadPage() {
  return (
    <Suspense fallback={<p className="text-[var(--muted)]">Loading import…</p>}>
      <UploadForm />
    </Suspense>
  );
}

function UploadForm() {
  const params = useSearchParams();
  const scope = useOrganizationScope();
  const requested = Number(params.get("project"));
  const [items, setItems] = useState<Project[] | null>(null);
  const [projectId, setProjectId] = useState("");
  const [projectName, setProjectName] = useState("");
  const [projectDescription, setProjectDescription] = useState("");
  const [mode, setMode] = useState<"file" | "paste">("file");
  const [paste, setPaste] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [dragging, setDragging] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const previewRef = useRef<HTMLElement>(null);
  const [reading, setReading] = useState(false);
  const [imported, setImported] = useState<number | null>(null);
  const files = useMemo(() => drafts.map(
    (draft) => new File([draft.markdown], draft.filename, { type: "text/markdown" }),
  ), [drafts, scope]);
  const tooMany = files.length > MAX_IMPORT_FILES;
  const issue = tooMany ? "Remove extra conversations to see the cost."
    : files.some((file) => file.size > MAX_IMPORT_BYTES) ? "Edit oversized conversations to fit the upload limit."
    : drafts.some((draft) => !draft.markdown.trim()) ? "Remove or restore empty conversations."
    : "";
  const { estimate, error: estimateError, refresh } = useEstimate(files, projectId, issue);

  useEffect(() => {
    if (!busy) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), 8000);
    return () => window.clearTimeout(timer);
  }, [busy]);

  useEffect(() => {
    projects()
      .then((page) => {
        setItems(page.results);
        const match = page.results.find((item) => item.id === requested);
        setProjectId(match ? String(match.id) : page.results[0] ? String(page.results[0].id) : NEW_PROJECT);
      })
      .catch((caught) => {
        setItems([]);
        setProjectId((current) => current || NEW_PROJECT);
        const text = errorText(caught, "Projects could not be loaded.");
        setError(text === "Internal Server Error" ? "Projects could not be loaded." : text);
      });
  }, [requested, scope]);

  function addDrafts(prepared: PreparedConversation[]) {
    requestAnimationFrame(() => previewRef.current?.scrollIntoView({ block: "start" }));
    setDrafts((current) => [...current, ...withUniqueNames(current, prepared)]);
  }

  async function addFiles(list: FileList | File[] | null) {
    const incoming = Array.from(list || []);
    if (!incoming.length) return;
    setError("");
    setMessage("");
    setReading(true);
    const problems: string[] = [];
    const prepared: PreparedConversation[] = [];
    for (const file of incoming) {
      try {
        prepared.push(...(await readConversationFile(file)));
      } catch (caught) {
        problems.push(caught instanceof Error ? caught.message : `${file.name} could not be imported.`);
      }
    }
    if (prepared.length) addDrafts(prepared);
    setError(problems.join(" "));
    setReading(false);
  }

  function addPaste() {
    if (!paste.trim()) {
      setError("Paste a conversation first.");
      return;
    }
    if (new Blob([paste]).size > MAX_IMPORT_BYTES) {
      setError(`That paste is larger than ${Math.round(MAX_IMPORT_BYTES / 1000)} KB. Split it into smaller parts.`);
      return;
    }
    setError("");
    setMessage("");
    try {
      const name = "pasted-conversation.txt";
      addDrafts(prepareImport(name, paste.replace(/\r\n/g, "\n").replace(/\r/g, "\n")));
      setPaste("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "That conversation could not be prepared.");
    }
  }

  function onDrop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();
    if (busy || reading) return;
    setDragging(false);
    void addFiles(event.dataTransfer.files);
  }

  function cancelImport() {
    setDrafts([]);
    setError("");
    setMessage("");
    setPaste("");
  }

  async function approve() {
    if (!estimate || !estimate.total.calls || busy || reading) return;
    const creating = projectId === NEW_PROJECT;
    const name = projectName.trim();
    if (creating && !name) {
      setError("Enter a name for the new project.");
      return;
    }
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const target = creating ? { name, description: projectDescription.trim() } : Number(projectId);
      const result = await uploadDocuments(target, files, estimate.quote);
      const duplicates = result.results.filter((entry) => entry.duplicate).length;
      const stored = result.results.length - duplicates;
      setImported(result.project_id);
      setMessage(`Imported ${stored} of ${files.length} conversations. ${duplicates} duplicates skipped.`);
      setDrafts([]);
      if (creating) {
        setProjectId(String(result.project_id));
        setProjectName("");
        setProjectDescription("");
        projects().then((page) => setItems(page.results)).catch(() => setProjectId(NEW_PROJECT));
      }
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) refresh();
      setError(errorText(caught, "Import failed."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-3xl">
      <p className="eyebrow">Chat history</p>
      <h1 className="page-title">Import a conversation</h1>
      <p className="mt-2 text-[var(--muted)]">
        Paste a chat or upload Markdown, text, or a ChatGPT or Claude JSON export. Preview checks cost and duplicates on this server. Nothing is saved or sent to Claude until you approve.
      </p>
      <p className="mt-2 text-sm text-[var(--muted)]">
        <Link className="underline" href="/guide">How to import your AI conversations</Link>
      </p>
      {error && !drafts.length ? <p className="mt-4 rounded-xl bg-[#f8e6e1] px-3 py-2 text-sm text-[var(--clay)]">{error}</p> : null}
      {message ? <p className="mt-4 rounded-xl bg-[#e5f4ef] px-3 py-2 text-sm text-[var(--teal)]">{message} {imported && <Link className="underline" href={`/projects/${imported}`}>View project</Link>}</p> : null}
      <fieldset disabled={busy || reading} className="mt-6 min-w-0 space-y-5">
        <section className="card p-5">
          <label className="block text-sm">
            Project
            <select className="field mt-1" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
              {items === null ? <option value="">Loading projects…</option> : null}
              <option value={NEW_PROJECT}>Create a new project</option>
              {items?.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          </label>
          {projectId === NEW_PROJECT ? (
            <div className="mt-3 space-y-3">
              <label className="block text-sm">
                New project name
                <input className="field mt-1" value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="Project name" />
              </label>
              <label className="block text-sm">
                Description
                <textarea className="field mt-1" rows={3} value={projectDescription} onChange={(event) => setProjectDescription(event.target.value)} placeholder="Optional" />
              </label>
            </div>
          ) : null}
        </section>

        <section className="card p-5">
          <div className="grid grid-cols-1 gap-2 rounded-xl bg-[#eef4f1] p-1 text-sm sm:grid-cols-2">
            <button className={`btn w-full ${mode === "file" ? "btn-ink" : "bg-white"}`} type="button" onClick={() => setMode("file")}>Upload a file</button>
            <button className={`btn w-full ${mode === "paste" ? "btn-ink" : "bg-white"}`} type="button" onClick={() => setMode("paste")}>Paste conversation</button>
          </div>
          {mode === "file" ? (
            <label
              className={`mt-4 block cursor-pointer rounded-2xl border border-dashed px-4 py-8 text-center ${dragging ? "border-[var(--teal)] bg-[#e5f4ef]" : "border-[var(--line)]"}`}
              onDragEnter={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragOver={(event) => event.preventDefault()}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              <span className="block font-medium">Drop a conversation here, or choose files</span>
              <span className="mt-1 block text-sm text-[var(--muted)]">.md, .markdown, .txt, or .json · up to {Math.round(MAX_IMPORT_BYTES / 1000)} KB each</span>
              <input
                className="sr-only"
                type="file"
                accept=".md,.markdown,.txt,.json,text/markdown,text/plain,application/json"
                multiple
                onChange={(event) => {
                  void addFiles(event.target.files);
                  event.target.value = "";
                }}
              />
            </label>
          ) : (
            <div className="mt-4">
              <label className="block text-sm">
                Conversation
                <textarea
                  className="field mt-1 min-h-48 font-mono text-sm"
                  value={paste}
                  onChange={(event) => setPaste(event.target.value)}
                  placeholder={"Paste the full chat. User and assistant lines, code blocks, lists, and timestamps are kept."}
                />
              </label>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-[var(--muted)]">{paste.trim() ? `${paste.length.toLocaleString()} characters` : "No file needed."}</p>
                <button className="btn btn-primary" type="button" onClick={addPaste}>Preview paste</button>
              </div>
            </div>
          )}
        </section>

        <section ref={previewRef} className="scroll-mt-4 space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 className="text-xl">Preview</h2>
              <p className="text-sm text-[var(--muted)]">
                {drafts.length ? `${drafts.length} conversation${drafts.length === 1 ? "" : "s"} ready` : "Nothing to import yet."}
                {tooMany ? ` Remove conversations until ${MAX_IMPORT_FILES} or fewer remain.` : ""}
              </p>
            </div>
          </div>
          {drafts.length > 0 && (
            <div aria-live="polite">
              {estimate ? <CostOverview estimate={estimate} /> : estimateError ? (
                <p className="text-sm text-[var(--clay)]">{estimateError} {!issue && <button type="button" className="underline" onClick={refresh}>Try again</button>}</p>
              ) : <p className="text-sm text-[var(--muted)]">Estimating cost and checking for duplicates…</p>}
            </div>
          )}
          {drafts.map((draft, index) => (
            <article key={draft.id} className="card p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate text-base">{headingOf(draft)}</h3>
                  <p className="text-xs text-[var(--muted)]">
                    {draft.filename}
                    {draft.messages ? ` · ${draft.messages} ${draft.messages === 1 ? "message" : "messages"}` : ""}
                    {` · ${Math.max(1, Math.round(new Blob([draft.markdown]).size / 1000))} KB`}
                  </p>
                </div>
                <div className="flex gap-2">
                  <button
                    className="btn"
                    type="button"
                    onClick={() => setDrafts((current) => current.map((item) => item.id === draft.id ? { ...item, editing: !item.editing } : item))}
                  >
                    {draft.editing ? "Done" : "Edit"}
                  </button>
                  <button
                    className="btn text-[var(--clay)]"
                    type="button"
                    onClick={() => setDrafts((current) => current.filter((item) => item.id !== draft.id))}
                  >
                    Remove
                  </button>
                </div>
              </div>
              {estimate && <FileCost item={estimate.items[index]} />}
              {draft.editing ? (
                <textarea
                  aria-label="Edit conversation"
                  className="field mt-3 min-h-56 font-mono text-sm"
                  value={draft.markdown}
                  onChange={(event) => {
                    const markdown = event.target.value;
                    setDrafts((current) => current.map((item) => item.id === draft.id ? { ...item, markdown, messages: countRoles(markdown) } : item));
                  }}
                />
              ) : (
                <pre aria-label="Conversation preview" className="mt-3 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-[#f6f3ec] px-3 py-3 text-sm text-[var(--ink)]">
                  {draft.markdown.length > EDITOR_LIMIT
                    ? `${draft.markdown.slice(0, 1800)}\n\n… ${draft.markdown.length.toLocaleString()} characters kept. Press Edit to change the full conversation.`
                    : draft.markdown}
                </pre>
              )}
            </article>
          ))}
        </section>

        {drafts.length > 0 && (
          <div className="space-y-2">
            {projectId === NEW_PROJECT && !projectName.trim() && <p className="text-sm text-[var(--muted)]">Enter a project name above to approve.</p>}
            <div className="flex flex-wrap items-center gap-2">
              {estimate?.total.calls !== 0 && (
                <button className="btn btn-primary" type="button" onClick={approve}
                  disabled={!estimate || busy || reading || (projectId === NEW_PROJECT && !projectName.trim())}>
                  {busy ? "Importing…" : estimate ? `Approve & process · ~${usd(estimate.total.usd)}` : "Approve & process"}
                </button>
              )}
              <button className="btn" type="button" onClick={cancelImport}>Cancel</button>
            </div>
            {error && <p role="alert" className="text-sm text-[var(--clay)]">{error}</p>}
            {slow && <p className="text-sm text-[var(--muted)]">Waiting for the server to confirm your import…</p>}
          </div>
        )}
      </fieldset>
    </div>
  );
}

async function readConversationFile(file: File) {
  const extension = file.name.includes(".") ? file.name.toLowerCase().split(".").pop() || "" : "";
  if (!["md", "markdown", "txt", "json"].includes(extension)) {
    throw new Error(`${file.name} must be a .md, .markdown, .txt, or .json file.`);
  }
  if (file.size > MAX_IMPORT_BYTES) {
    throw new Error(`${file.name} is larger than ${Math.round(MAX_IMPORT_BYTES / 1000)} KB. Split the conversation and import it in smaller parts.`);
  }
  const text = (await file.text()).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (text.includes("\u0000")) {
    throw new Error(`${file.name} is not a text conversation. Upload Markdown, text, or a JSON export.`);
  }
  if (!text.trim()) throw new Error(`${file.name} is empty.`);
  return prepareImport(file.name, text);
}

function withUniqueNames(existing: Draft[], incoming: PreparedConversation[]): Draft[] {
  const used = new Set(existing.map((item) => item.filename.toLowerCase()));
  return incoming.map((item) => {
    let filename = item.filename.toLowerCase().endsWith(".md") ? item.filename : `${item.filename.replace(/\.[^.]+$/, "")}.md`;
    let number = 2;
    while (used.has(filename.toLowerCase())) {
      filename = `${filename.replace(/\.md$/i, "")}-${number}.md`;
      number += 1;
    }
    used.add(filename.toLowerCase());
    return { ...item, filename, id: crypto.randomUUID(), editing: false };
  });
}

function headingOf(draft: Draft) {
  const heading = draft.markdown.split("\n").find((line) => line.startsWith("# "));
  return heading ? heading.slice(2).trim() : draft.filename;
}

function countRoles(markdown: string) {
  return (markdown.match(/^## (User|Assistant|System)$/gm) || []).length;
}
