import { applyOps, OpError, parseSystem, type HostMessage, type WebviewMessage } from "@covise/core";
import { registry } from "@covise/blocks";
import { generate } from "@covise/codegen/generate";
import sample from "../../../e2e/fixtures/shop.yaml?raw";
import shortlinks from "../../../examples/shortlinks/system.yaml?raw";
import { Simulator } from "./simulator";

const params = new URLSearchParams(location.search);
document.body.classList.add(params.get("theme") === "light" ? "vscode-light" : "vscode-dark");

// ?example=shortlinks opens the tutorial project (used for the README screenshots).
let text = params.get("empty") !== null ? "version: 1\nname: my-system\n" : params.get("example") === "shortlinks" ? shortlinks : sample;
let version = 1;
const listeners = new Set<(m: HostMessage) => void>();
const send = (m: HostMessage) => setTimeout(() => listeners.forEach((l) => l(m)), 0);
const log: WebviewMessage[] = [];
const simulator = new Simulator(text, (m) => send(m));
const historySeconds = Number(params.get("history") ?? 0);

window.__coviseBridge = {
  post(message: WebviewMessage) {
    log.push(message);
    switch (message.type) {
      case "ready":
        send({ type: "document", text, version });
        if (params.get("live") !== null) {
          send({ type: "runState", state: "running" });
          simulator.start(historySeconds);
        } else {
          send({ type: "runState", state: "stopped" });
          send({ type: "live", snapshot: null });
        }
        break;
      case "ops":
        try {
          text = applyOps(text, message.ops);
          version++;
          simulator.setText(text);
          send({ type: "document", text, version });
        } catch (error) {
          send({ type: "error", message: error instanceof OpError ? error.message : String(error) });
        }
        break;
      case "generate": {
        const parsed = parseSystem(text);
        if (!parsed.ok) break;
        const result = generate(parsed.model, registry);
        setTimeout(
          () =>
            send({
              type: "generated",
              summary: { at: Date.now(), ok: result.ok, written: result.files.length, created: 0, removed: 0, conflicts: [] },
            }),
          400,
        );
        break;
      }
      case "run":
        send({ type: "runState", state: "starting" });
        setTimeout(() => {
          send({ type: "runState", state: "running" });
          simulator.start();
        }, 1200);
        break;
      case "stop":
        send({ type: "runState", state: "stopping" });
        simulator.stop();
        setTimeout(() => send({ type: "runState", state: "stopped" }), 800);
        break;
      case "getTrace":
        simulator.trace(message.traceId);
        break;
      case "liveAt":
        simulator.setViewAt(message.at);
        break;
      default:
        break;
    }
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

Object.assign(window, { __coviseHarness: { getText: () => text, log, host: (m: HostMessage) => send(m) } });

await import("../src/main");
