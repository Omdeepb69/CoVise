import type { WebApi, WebContext } from "./nextjs.js";

interface Page {
  path: string;
  content: string;
}

const GLOBALS_CSS = `:root {
  color-scheme: light dark;
  --bg: oklch(0.985 0.004 250);
  --surface: oklch(1 0 0);
  --surface-sunken: oklch(0.965 0.006 250);
  --text: oklch(0.22 0.02 250);
  --text-muted: oklch(0.47 0.02 250);
  --line: oklch(0.88 0.01 250);
  --accent: oklch(0.52 0.17 255);
  --on-accent: oklch(0.99 0 0);
  --danger: oklch(0.52 0.19 25);
  --success: oklch(0.5 0.13 150);
  --ring: color-mix(in oklch, var(--accent) 70%, transparent);
  --shadow: 0 1px 2px oklch(0.3 0.02 250 / 0.08), 0 4px 16px oklch(0.3 0.02 250 / 0.06);

  --space-1: 0.25rem;
  --space-2: 0.5rem;
  --space-3: 0.75rem;
  --space-4: 1rem;
  --space-6: 1.5rem;
  --space-8: 2rem;
  --space-12: 3rem;
  --radius-sm: 0.5rem;
  --radius-md: 0.875rem;
  --dur-press: 120ms;
  --dur-hover: 150ms;
  --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  --font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: oklch(0.17 0.01 250);
    --surface: oklch(0.215 0.012 250);
    --surface-sunken: oklch(0.19 0.01 250);
    --text: oklch(0.95 0.005 250);
    --text-muted: oklch(0.74 0.015 250);
    --line: oklch(0.34 0.015 250);
    --accent: oklch(0.72 0.14 255);
    --on-accent: oklch(0.18 0.02 255);
    --danger: oklch(0.74 0.15 25);
    --success: oklch(0.76 0.13 150);
    --shadow: 0 1px 2px oklch(0 0 0 / 0.3), 0 4px 16px oklch(0 0 0 / 0.25);
  }
}

*,
*::before,
*::after {
  box-sizing: border-box;
}

html {
  -webkit-text-size-adjust: 100%;
  scrollbar-gutter: stable;
}

body {
  margin: 0;
  min-height: 100dvh;
  background: var(--bg);
  color: var(--text);
  font: 400 1rem/1.55 var(--font);
  font-kerning: normal;
}

.page {
  max-inline-size: 40rem;
  margin-inline: auto;
  padding: var(--space-12) var(--space-4) max(var(--space-12), env(safe-area-inset-bottom));
  display: grid;
  gap: var(--space-8);
}

.page-head h1 {
  margin: 0;
  font-size: clamp(1.75rem, 1.4rem + 1.5vw, 2.25rem);
  line-height: 1.15;
  letter-spacing: -0.02em;
  text-wrap: balance;
}

.page-head p {
  margin: var(--space-2) 0 0;
}

h2 {
  margin: 0 0 var(--space-4);
  font-size: 1.125rem;
  line-height: 1.3;
}

.muted {
  color: var(--text-muted);
}

.card {
  background: var(--surface);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow);
  padding: var(--space-6);
}

.field {
  display: grid;
  gap: var(--space-2);
}

.field label {
  font-weight: 600;
  line-height: 1.3;
}

.field-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.input {
  flex: 1 1 14rem;
  min-block-size: 2.75rem;
  padding: var(--space-2) var(--space-3);
  border: 1px solid color-mix(in oklch, var(--text) 35%, transparent);
  border-radius: var(--radius-sm);
  background: var(--surface-sunken);
  color: inherit;
  font: inherit;
}

.input[aria-invalid="true"] {
  border-color: var(--danger);
}

.button {
  min-block-size: 2.75rem;
  padding: var(--space-2) var(--space-6);
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--accent);
  color: var(--on-accent);
  font: 600 1rem/1.2 var(--font);
  cursor: pointer;
  transition:
    transform var(--dur-press) var(--ease-out),
    background-color var(--dur-hover) ease;
}

.button:active:not(:disabled) {
  transform: scale(0.97);
}

.button:disabled {
  cursor: progress;
  opacity: 0.7;
}

@media (hover: hover) and (pointer: fine) {
  .button:hover:not(:disabled) {
    background: color-mix(in oklch, var(--accent) 88%, var(--text));
  }
}

.button-quiet {
  display: inline-flex;
  align-items: center;
  background: transparent;
  color: var(--accent);
  padding-inline: 0;
  text-decoration: underline;
  text-underline-offset: 0.2em;
}

:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}

.message {
  min-block-size: 1.55em;
  margin: var(--space-3) 0 0;
}

.message[data-status="error"] {
  color: var(--danger);
}

.message[data-status="success"] {
  color: var(--success);
}

.notice {
  display: grid;
  gap: var(--space-2);
  justify-items: start;
}

.notice p {
  margin: 0;
  color: var(--danger);
}

.empty {
  margin: 0;
  color: var(--text-muted);
}

.items {
  list-style: none;
  margin: 0;
  padding: 0;
}

.items li {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: var(--space-4);
  padding-block: var(--space-3);
}

.items li + li {
  border-top: 1px solid var(--line);
}

.item-name {
  overflow-wrap: anywhere;
}

.items time,
.items .status {
  flex-shrink: 0;
  font-size: 0.875rem;
  font-variant-numeric: tabular-nums;
}

.status-error {
  color: var(--danger);
}

.skeleton {
  block-size: 1.25rem;
  margin-block: var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--surface-sunken);
}

@media (prefers-reduced-motion: reduce) {
  .button {
    transition: background-color var(--dur-hover) ease;
  }
  .button:active:not(:disabled) {
    transform: none;
  }
}
`;

function layout(ctx: WebContext): string {
  return `import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: ${JSON.stringify(ctx.system.name)},
  description: ${JSON.stringify(`The ${ctx.node.id} web app of ${ctx.system.name}.`)},
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`;
}

function itemsPage(ctx: WebContext, api: WebApi): Page[] {
  const svc = api.dep.target.id;
  const page = `import type { components } from "@/api/${svc}";
import { describeError, unwrap } from "@/gen/errors";
import { ${api.name} } from "@/gen/server";
import { CreateItem } from "./create-item";

// Rendered on every request: the data changes, and ${svc} is not running during next build.
export const dynamic = "force-dynamic";

type Item = components["schemas"]["ItemOut"];

const when = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

export default async function Home() {
  let items: Item[] = [];
  let error: string | undefined;
  try {
    // A server component calls ${svc} directly on the internal network. The browser only gets HTML.
    items = await unwrap("${svc}", ${api.name}.GET("/items", { params: { query: { limit: 50 } } }));
  } catch (e) {
    error = describeError(e);
  }

  return (
    <main className="page">
      <header className="page-head">
        <h1>Items</h1>
        <p className="muted">Rendered by ${ctx.node.id} on the server, from ${svc}.</p>
      </header>

      <CreateItem />

      <section className="card" aria-labelledby="items-heading">
        <h2 id="items-heading">Latest items</h2>
        {error ? (
          <div className="notice" role="alert">
            <p>{error}</p>
            <a className="button button-quiet" href="">
              Try again
            </a>
          </div>
        ) : items.length === 0 ? (
          <p className="empty">No items yet. Create the first one above.</p>
        ) : (
          <ul className="items">
            {items.map((item) => (
              <li key={item.id}>
                <span className="item-name">{item.name}</span>
                <time className="muted" dateTime={item.created_at}>
                  {when.format(new Date(item.created_at))}&nbsp;UTC
                </time>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
`;

  const actions = `"use server";

import { revalidatePath } from "next/cache";
import { describeError, unwrap } from "@/gen/errors";
import { ${api.name} } from "@/gen/server";

export interface CreateItemState {
  status: "idle" | "success" | "error";
  message: string;
}

/**
 * A Server Action: the form posts to ${ctx.node.id}, and ${ctx.node.id} calls ${svc} on the server.
 * ${svc} never has to be reachable from the browser.
 */
export async function createItem(_previous: CreateItemState, form: FormData): Promise<CreateItemState> {
  const name = String(form.get("name") ?? "").trim();
  const key = String(form.get("idempotencyKey") ?? "");
  if (!name) return { status: "error", message: "Enter a name." };
  try {
    const item = await unwrap(
      "${svc}",
      ${api.name}.POST("/items", {
        body: { name },
        // ${api.idempotency ? `${svc} has idempotency keys on: a retry of the same submission replays the first answer.` : `${svc} ignores this until you turn on its idempotency keys; then a retry of the same submission replays the first answer.`}
        headers: key ? { "Idempotency-Key": key } : undefined,
      }),
    );
    revalidatePath("/");
    return { status: "success", message: \`Created “\${item.name}”.\` };
  } catch (error) {
    return { status: "error", message: describeError(error) };
  }
}
`;

  const form = `"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { newIdempotencyKey } from "@/gen/errors";
import { createItem, type CreateItemState } from "./actions";

const initial: CreateItemState = { status: "idle", message: "" };

export function CreateItem() {
  const [state, dispatch, pending] = useActionState(createItem, initial);
  const [name, setName] = useState("");
  const input = useRef<HTMLInputElement>(null);
  // One key per submission: a retry of the same name reuses it, so the item is created once.
  const submission = useRef<{ key: string; name: string } | undefined>(undefined);

  useEffect(() => {
    if (state.status === "success") {
      setName("");
      submission.current = undefined;
    }
    if (state.status === "error") input.current?.focus();
  }, [state]);

  function submit(form: FormData) {
    const value = String(form.get("name") ?? "").trim();
    if (submission.current?.name !== value) submission.current = { key: newIdempotencyKey(), name: value };
    form.set("idempotencyKey", submission.current.key);
    dispatch(form);
  }

  const failed = state.status === "error";
  return (
    <form className="card" action={submit} aria-labelledby="create-heading">
      <h2 id="create-heading">New item</h2>
      <div className="field">
        <label htmlFor="item-name">Name</label>
        <div className="field-row">
          <input
            ref={input}
            id="item-name"
            name="name"
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={200}
            autoComplete="off"
            enterKeyHint="done"
            aria-invalid={failed || undefined}
            aria-describedby="create-message"
          />
          <button className="button" type="submit" disabled={pending}>
            {pending ? "Creating…" : "Create item"}
          </button>
        </div>
      </div>
      <p id="create-message" className="message" data-status={state.status} role="status" aria-live="polite">
        {pending ? "" : state.message}
      </p>
    </form>
  );
}
`;

  const loading = `export default function Loading() {
  return (
    <main className="page" aria-busy="true">
      <header className="page-head">
        <h1>Items</h1>
      </header>
      <section className="card" aria-label="Loading items">
        <div className="skeleton" />
        <div className="skeleton" />
        <div className="skeleton" />
      </section>
    </main>
  );
}
`;
  return [
    { path: "app/page.tsx", content: page },
    { path: "app/actions.ts", content: actions },
    { path: "app/create-item.tsx", content: form },
    { path: "app/loading.tsx", content: loading },
  ];
}

function servicesPage(ctx: WebContext): Page {
  const calls = ctx.apis
    .map((a) => `    check("${a.dep.target.id}", unwrap("${a.dep.target.id}", ${a.name}.GET("/"))),`)
    .join("\n");
  return {
    path: "app/page.tsx",
    content: `import { describeError, unwrap } from "@/gen/errors";
import { ${ctx.apis.map((a) => a.name).join(", ")} } from "@/gen/server";

// Rendered on every request: the services are not running during next build.
export const dynamic = "force-dynamic";

async function check(service: string, call: Promise<unknown>) {
  try {
    await call;
    return { service, ok: true, message: "Answering" };
  } catch (e) {
    return { service, ok: false, message: describeError(e) };
  }
}

export default async function Home() {
  // Calls in parallel: the page is as slow as the slowest one, not the sum.
  const results = await Promise.all([
${calls}
  ]);
  return (
    <main className="page">
      <header className="page-head">
        <h1>{${JSON.stringify(ctx.system.name)}}</h1>
        <p className="muted">Rendered by ${ctx.node.id} on the server. Replace this page with your own.</p>
      </header>
      <section className="card" aria-labelledby="services-heading">
        <h2 id="services-heading">Services</h2>
        <ul className="items">
          {results.map((r) => (
            <li key={r.service}>
              <span className="item-name">{r.service}</span>
              <span className={r.ok ? "status muted" : "status status-error"}>
                {r.message}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
`,
  };
}

function welcomePage(ctx: WebContext): Page {
  return {
    path: "app/page.tsx",
    content: `export default function Home() {
  return (
    <main className="page">
      <header className="page-head">
        <h1>{${JSON.stringify(ctx.system.name)}}</h1>
        <p className="muted">
          ${ctx.node.id} is running. Connect it to a service on the Covise canvas and generate again to get a typed client for it.
        </p>
      </header>
    </main>
  );
}
`,
  };
}

export function starterPages(ctx: WebContext): Page[] {
  const items = ctx.apis.find((a) => a.items);
  const pages = items ? itemsPage(ctx, items) : [ctx.apis.length ? servicesPage(ctx) : welcomePage(ctx)];
  // An app icon: Next.js links it under the base path, so browsers stop asking for /favicon.ico.
  const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#3d63c9"/><path d="M9 11h14M9 16h14M9 21h9" stroke="#fff" stroke-width="2.5" stroke-linecap="round"/></svg>\n`;
  return [
    { path: "app/layout.tsx", content: layout(ctx) },
    { path: "app/globals.css", content: GLOBALS_CSS },
    { path: "app/icon.svg", content: icon },
    ...pages,
  ];
}
