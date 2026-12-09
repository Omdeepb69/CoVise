import type { z } from "zod";
import type { Protocol } from "./protocols.js";

export type BlockCategory = "edge" | "frontend" | "compute" | "database" | "cache" | "messaging" | "storage" | "external";

export const CATEGORY_LABEL: Record<BlockCategory, string> = {
  edge: "Edge & ingress",
  frontend: "Frontend",
  compute: "Compute",
  database: "Databases",
  cache: "Cache",
  messaging: "Messaging",
  storage: "Storage",
  external: "Third-party services",
};

export interface BlockLearning {
  summary: string;
  useWhen: string[];
  avoidWhen: string[];
  pitfalls: string[];
  scaling: string;
}

export interface BlockManifest {
  type: string;
  label: string;
  category: BlockCategory;
  icon: string;
  defaultId: string;
  description: string;
  technology: string;
  serves: Protocol[];
  calls: Protocol[];
  entrypoint?: boolean;
  config: z.ZodObject;
  learn: BlockLearning;
}

export interface BlockRegistry {
  get(type: string): BlockManifest | undefined;
  all(): BlockManifest[];
}

export function createRegistry(manifests: BlockManifest[]): BlockRegistry {
  const byType = new Map(manifests.map((m) => [m.type, m]));
  return {
    get: (type) => byType.get(type),
    all: () => [...manifests],
  };
}
