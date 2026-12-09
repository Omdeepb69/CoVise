import type { HostMessage, WebviewMessage } from "@covise/core";

export interface Bridge {
  post(message: WebviewMessage): void;
  subscribe(listener: (message: HostMessage) => void): () => void;
}

interface VsCodeApi {
  postMessage(message: unknown): void;
}

declare global {
  interface Window {
    acquireVsCodeApi?: () => VsCodeApi;
    __coviseBridge?: Bridge;
  }
}

function vscodeBridge(api: VsCodeApi): Bridge {
  return {
    post: (message) => api.postMessage(message),
    subscribe(listener) {
      const handler = (event: MessageEvent<HostMessage>) => {
        if (event.data && typeof event.data === "object" && "type" in event.data) listener(event.data);
      };
      window.addEventListener("message", handler);
      return () => window.removeEventListener("message", handler);
    },
  };
}

let bridge: Bridge | undefined;

export function getBridge(): Bridge {
  if (bridge) return bridge;
  if (window.__coviseBridge) bridge = window.__coviseBridge;
  else if (window.acquireVsCodeApi) bridge = vscodeBridge(window.acquireVsCodeApi());
  else throw new Error("Covise canvas must run inside VS Code or the development harness.");
  return bridge;
}
