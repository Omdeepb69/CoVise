import type { NormalizedEdge, NormalizedSystem } from "@covise/core";

/**
 * Interview mode: system-design questions an AI agent asks over MCP, with a rubric computed from
 * the candidate's design. The rubric is what an interviewer looks for; the agent probes it live
 * with estimate_capacity, load_test and inject_fault.
 */
export interface RubricItem {
  id: string;
  /** What the interviewer looks for. */
  title: string;
  /** Why it matters for this question. */
  why: string;
  check: (s: NormalizedSystem) => { met: boolean; evidence: string };
}

export interface Question {
  id: string;
  title: string;
  /** The question, as the interviewer asks it. */
  prompt: string;
  /** Numbers the candidate may ask for. */
  requirements: string[];
  /** Follow-ups the interviewer can use once a design exists. */
  probes: string[];
  rubric: RubricItem[];
}

const nodesOf = (s: NormalizedSystem, ...types: string[]) => s.nodes.filter((n) => types.includes(n.type));
const node = (s: NormalizedSystem, id: string) => s.nodes.find((n) => n.id === id);
const typeOf = (s: NormalizedSystem, id: string) => node(s, id)?.type;
const edgesBetween = (s: NormalizedSystem, from: string[], to: string[]) => s.edges.filter((e) => from.includes(typeOf(s, e.from) ?? "") && to.includes(typeOf(s, e.to) ?? ""));
const list = (ns: { id: string }[]) => ns.map((n) => n.id).join(", ");
const SERVICES = ["fastapi-service", "saga", "read-model"];
const BROKERS = ["rabbitmq", "kafka", "nats"];

const has = (title: string, why: string, id: string, types: string[], label: string): RubricItem => ({
  id,
  title,
  why,
  check: (s) => {
    const found = nodesOf(s, ...types);
    return { met: found.length > 0, evidence: found.length ? `${label}: ${list(found)}` : `no ${label} on the diagram` };
  },
});

const gateway: RubricItem = has("A single entry point", "One place for TLS, routing and protecting the system from abusive clients.", "gateway", ["nginx"], "gateway");

const redundantApi: RubricItem = {
  id: "redundancy",
  title: "No single instance in the request path",
  why: "One crashed process must not take the product down; it also lets you deploy without downtime.",
  check: (s) => {
    const single = nodesOf(s, ...SERVICES).filter((n) => Number(n.config.replicas ?? 1) < 2);
    const services = nodesOf(s, ...SERVICES);
    if (!services.length) return { met: false, evidence: "no service on the diagram" };
    return { met: !single.length, evidence: single.length ? `one replica: ${list(single)}` : `every service has 2 or more replicas (${services.map((n) => `${n.id} ×${n.config.replicas}`).join(", ")})` };
  },
};

const rateLimit: RubricItem = {
  id: "rate-limit",
  title: "Abuse protection at the edge",
  why: "A runaway client or a scraper must not be able to exhaust the system for everyone.",
  check: (s) => {
    const gws = nodesOf(s, "nginx");
    const on = gws.filter((n) => n.config.rateLimitEnabled);
    return { met: gws.length > 0 && on.length === gws.length, evidence: !gws.length ? "no gateway" : on.length === gws.length ? `rate limit on at ${list(on)}` : "a gateway has its rate limit off" };
  },
};

const callsGuarded = (from: string[], label: string): RubricItem => ({
  id: "third-party-guarded",
  title: `Calls to ${label} fail fast`,
  why: "A slow or dead provider must not tie up your workers: a short timeout, and a circuit breaker to stop calling it for a while.",
  check: (s) => {
    const calls = edgesBetween(s, from, ["external-api"]).filter((e): e is Extract<NormalizedEdge, { protocol: "http" }> => e.protocol === "http");
    if (!calls.length) return { met: false, evidence: `nothing calls a third party from ${from.join(" or ")}` };
    const weak = calls.filter((e) => !(e.config.circuitBreaker && e.config.timeoutMs <= 3000));
    return {
      met: !weak.length,
      evidence: weak.length ? `${weak.map((e) => `${e.from} → ${e.to} (timeout ${e.config.timeoutMs} ms, breaker ${e.config.circuitBreaker ? "on" : "off"})`).join("; ")}` : calls.map((e) => `${e.from} → ${e.to}: timeout ${e.config.timeoutMs} ms, breaker on`).join("; "),
    };
  },
});

const outbox: RubricItem = {
  id: "outbox",
  title: "Messages are not lost when a process dies",
  why: "Writing to the database and publishing a message are two systems: without an outbox, a crash in between loses the message or sends one for a write that never happened.",
  check: (s) => {
    const publish = s.edges.filter((e) => BROKERS.includes(typeOf(s, e.to) ?? "") && (e.config as { mode?: string }).mode !== "consume" && SERVICES.includes(typeOf(s, e.from) ?? ""));
    if (!publish.length) return { met: false, evidence: "no service publishes to a queue or topic" };
    const direct = publish.filter((e) => (e.config as { delivery?: string }).delivery !== "outbox");
    return { met: !direct.length, evidence: direct.length ? `direct publish: ${direct.map((e) => `${e.from} → ${e.to}`).join(", ")}` : `outbox on ${publish.map((e) => `${e.from} → ${e.to}`).join(", ")}` };
  },
};

const asyncWork = (what: string): RubricItem => ({
  id: "async",
  title: `${what} happens off the request path`,
  why: "The user should not wait for slow work, and a burst should queue up rather than time out.",
  check: (s) => {
    const consumers = s.edges.filter((e) => (e.config as { mode?: string }).mode === "consume" && BROKERS.includes(typeOf(s, e.to) ?? ""));
    const fed = consumers.filter((c) => s.edges.some((p) => p.to === c.to && p.from !== c.from && SERVICES.includes(typeOf(s, p.from) ?? "")));
    return { met: fed.length > 0, evidence: fed.length ? `queued: ${fed.map((c) => `${c.to} → ${c.from}`).join(", ")}` : "no service hands work to a worker through a queue or topic" };
  },
});

const cacheOnReads: RubricItem = {
  id: "cache",
  title: "Hot reads served from a cache",
  why: "Reads outnumber writes by far: answering them from memory keeps the database for writes and misses.",
  check: (s) => {
    const e = edgesBetween(s, SERVICES, ["redis"]);
    return { met: e.length > 0, evidence: e.length ? `cache: ${e.map((x) => `${x.from} → ${x.to}`).join(", ")}` : "no service uses a cache" };
  },
};

const durableStore: RubricItem = has("A durable store of record", "Data that must survive restarts lives in a database, not in a cache.", "database", ["postgres", "mysql"], "database");

export const QUESTIONS: Question[] = [
  {
    id: "url-shortener",
    title: "Design a URL shortener",
    prompt: "Design a service like bit.ly: users create short links, and anyone opening a short link is redirected to the long URL.",
    requirements: ["100 million links created per month (about 40 per second)", "Redirects outnumber creations 100 to 1 (about 4,000 per second, peaks of 3×)", "A redirect should take under 50 ms", "Links never expire"],
    probes: ["What happens when one instance of the API crashes?", "A single client starts hammering the create endpoint. What protects you?", "Where does a redirect read from, and what happens on a miss?", "Use estimate_capacity: how far is this design from the redirect rate?"],
    rubric: [gateway, durableStore, cacheOnReads, redundantApi, rateLimit],
  },
  {
    id: "notifications",
    title: "Design a notification service",
    prompt: "Design the service that sends an email and a push notification when something happens in the product (an order ships, a comment is posted). Email goes through a third-party provider.",
    requirements: ["About 2 million notifications per day, bursts of 500 per second", "The provider is sometimes slow, sometimes down for minutes", "No notification may be lost; sending one twice is bad but tolerable"],
    probes: ["The email provider is down for 10 minutes. What happens to the notifications meanwhile?", "The API process dies right after saving the event. Is the notification lost?", "Inject latency on the connection to the provider: does the API slow down?"],
    rubric: [durableStore, asyncWork("Sending"), outbox, callsGuarded(["worker"], "the provider"), {
      id: "provider-off-path",
      title: "The provider is called by workers, not by the API",
      why: "If the API calls the provider while the user waits, a slow provider becomes a slow product.",
      check: (s) => {
        const direct = edgesBetween(s, SERVICES, ["external-api"]);
        return { met: !direct.length && edgesBetween(s, ["worker"], ["external-api"]).length > 0, evidence: direct.length ? `called on the request path: ${direct.map((e) => `${e.from} → ${e.to}`).join(", ")}` : edgesBetween(s, ["worker"], ["external-api"]).length ? "only workers call the provider" : "nothing calls the provider" };
      },
    }],
  },
  {
    id: "checkout",
    title: "Design checkout for an online shop",
    prompt: "Design checkout: the user places an order, the payment is charged through a payment provider, stock is reserved, and the order is confirmed. Any step can fail.",
    requirements: ["About 50 orders per second at peak", "Never charge for an order that is not placed; never ship one that is not paid", "The payment provider sometimes times out"],
    probes: ["The payment succeeded but stock reservation failed. What happens to the money?", "The user clicks Pay twice. How many charges?", "The provider times out: did the charge happen or not?"],
    rubric: [
      durableStore,
      has("The multi-step process is coordinated explicitly", "Each step can fail after earlier ones succeeded: a saga records progress and runs compensations (refund, release stock).", "saga", ["saga"], "saga"),
      callsGuarded(["fastapi-service", "saga", "worker"], "the payment provider"),
      outbox,
      redundantApi,
    ],
  },
  {
    id: "news-feed",
    title: "Design a news feed",
    prompt: "Design the home feed of a social product: users post, and each user sees recent posts from the people they follow.",
    requirements: ["10 million daily users, each opening the feed about 10 times a day", "Posting: about 100 posts per second", "The feed should load in under 200 ms; a post may take a few seconds to appear"],
    probes: ["Where is a user's feed computed: when they read it, or when someone posts?", "A celebrity with 10 million followers posts. What happens?", "The read side falls behind. What do users see?"],
    rubric: [
      durableStore,
      has("A read model shaped for the feed", "Reads dominate: a read model (CQRS) built from events serves the feed without joining at read time.", "read-model", ["read-model"], "read model"),
      {
        id: "events",
        title: "Posts flow as events",
        why: "Fan-out happens asynchronously from a log of posts, so posting stays fast and readers catch up.",
        check: (s) => {
          const topics = edgesBetween(s, SERVICES, ["kafka"]);
          return { met: topics.length > 0, evidence: topics.length ? `events: ${topics.map((e) => `${e.from} → ${e.to}`).join(", ")}` : "no service publishes to a Kafka topic" };
        },
      },
      cacheOnReads,
      redundantApi,
    ],
  },
];

export function findQuestion(id: string): Question | undefined {
  return QUESTIONS.find((q) => q.id === id);
}

export interface Review {
  question: string;
  met: number;
  of: number;
  items: { id: string; title: string; why: string; met: boolean; evidence: string }[];
}

export function reviewDesign(q: Question, system: NormalizedSystem): Review {
  const items = q.rubric.map((r) => ({ id: r.id, title: r.title, why: r.why, ...r.check(system) }));
  return { question: q.id, met: items.filter((i) => i.met).length, of: items.length, items };
}

/** The interviewer's instructions: the MCP prompt's text. */
export function interviewPrompt(q: Question): string {
  return `You are interviewing me for a system design role, using Covise. Act as the interviewer throughout.

The question: **${q.title}.** ${q.prompt}

How to run the interview:
1. Ask me the question. Let me ask clarifying questions; answer with these numbers only when I ask:
${q.requirements.map((r) => `   - ${r}`).join("\n")}
2. I design it on the Covise canvas (or ask you to make edits: do only what I ask). Do not design it for me, and do not reveal the rubric.
3. Once there is a design, call interview_review with question "${q.id}" to see what it covers. Ask about the gaps as an interviewer would, one at a time, without naming the answer.
4. Probe it for real when it runs: generate and run it, then use estimate_capacity, load_test and inject_fault. Follow-ups you can use:
${q.probes.map((p) => `   - ${p}`).join("\n")}
5. At the end, give me a short debrief: what was strong, what was missing (from interview_review), and one thing to study next.

Keep each of your turns short, like a real interviewer.`;
}
