import { describe, expect, it } from "vitest";
import { normalize, parseSystem, type NormalizedSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { findQuestion, interviewPrompt, QUESTIONS, reviewDesign } from "../src/index.js";

const sys = (yaml: string): NormalizedSystem => {
  const p = parseSystem(`version: 1\nname: x\n${yaml}\nlayout: {}\n`);
  if (!p.ok) throw new Error(p.error);
  const s = normalize(p.model, registry);
  expect(s.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return s;
};

const naive = sys(`nodes:
  api: { type: fastapi-service, config: { replicas: 1 } }
  db: { type: postgres }
  mail: { type: external-api }
edges:
  - { from: api, to: db }
  - { from: api, to: mail }`);

const GOOD: Record<string, NormalizedSystem> = {
  "url-shortener": sys(`nodes:
  gateway: { type: nginx }
  api: { type: fastapi-service, config: { replicas: 3 } }
  db: { type: postgres }
  cache: { type: redis }
edges:
  - { from: gateway, to: api }
  - { from: api, to: db }
  - { from: api, to: cache }`),
  notifications: sys(`nodes:
  api: { type: fastapi-service }
  db: { type: postgres }
  mq: { type: rabbitmq }
  worker: { type: worker }
  mail: { type: external-api }
edges:
  - { from: api, to: db }
  - { from: api, to: mq, config: { queue: notify, delivery: outbox } }
  - { from: worker, to: mq, config: { mode: consume, queue: notify } }
  - { from: worker, to: mail, config: { timeoutMs: 2000, circuitBreaker: true } }`),
  checkout: sys(`nodes:
  api: { type: fastapi-service, config: { replicas: 2 } }
  checkout: { type: saga, config: { replicas: 2 } }
  db: { type: postgres }
  mq: { type: rabbitmq }
  payments: { type: external-api }
edges:
  - { from: api, to: db }
  - { from: api, to: mq, config: { queue: orders, delivery: outbox } }
  - { from: checkout, to: db }
  - { from: checkout, to: payments, config: { timeoutMs: 2000, circuitBreaker: true } }`),
  "news-feed": sys(`nodes:
  api: { type: fastapi-service, config: { replicas: 2 } }
  db: { type: postgres }
  cache: { type: redis }
  events: { type: kafka }
  feed: { type: read-model, config: { replicas: 2 } }
  feeddb: { type: postgres }
edges:
  - { from: api, to: db }
  - { from: api, to: cache }
  - { from: api, to: events, config: { topic: posts, delivery: outbox } }
  - { from: feed, to: events, config: { mode: consume, topic: posts } }
  - { from: feed, to: feeddb }`),
};

describe("interview rubric", () => {
  it("has a good design meeting every item of each question, and a naive one meeting few", () => {
    for (const q of QUESTIONS) {
      const good = reviewDesign(q, GOOD[q.id]!);
      expect(good.items.filter((i) => !i.met), q.id).toEqual([]);
      const bad = reviewDesign(q, naive);
      expect(bad.met, q.id).toBeLessThan(bad.of / 2 + 1);
    }
  });

  it("explains each verdict with evidence from the design", () => {
    const r = reviewDesign(findQuestion("notifications")!, naive);
    const by = Object.fromEntries(r.items.map((i) => [i.id, i]));
    expect(by["provider-off-path"]).toMatchObject({ met: false, evidence: "called on the request path: api → mail" });
    expect(by["third-party-guarded"]).toMatchObject({ met: false });
    expect(by["outbox"]!.evidence).toBe("no service publishes to a queue or topic");
    expect(reviewDesign(findQuestion("url-shortener")!, naive).items.find((i) => i.id === "redundancy")!.evidence).toBe("one replica: api");
  });

  it("gives the interviewer the question, the numbers to reveal on request, and the review tool", () => {
    const text = interviewPrompt(findQuestion("url-shortener")!);
    expect(text).toContain("Design a URL shortener");
    expect(text).toContain("about 4,000 per second");
    expect(text).toContain('interview_review with question "url-shortener"');
    expect(text).toMatch(/do not reveal the rubric/);
  });
});
