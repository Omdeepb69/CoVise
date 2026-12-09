import { z } from "zod";

export const NODE_ID = /^[a-z][a-z0-9-]{0,39}$/;

export const nodeIdSchema = z
  .string()
  .regex(NODE_ID, "Lowercase letters, digits and '-', starting with a letter, at most 40 characters");

export const rawNodeSchema = z.object({
  type: z.string().min(1),
  label: z.string().optional(),
  notes: z.string().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

export const rawEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  protocol: z.string().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

export const positionSchema = z.object({ x: z.number(), y: z.number() });

export const systemSchema = z.object({
  version: z.literal(1),
  name: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,39}$/, "Lowercase letters, digits and '-'")
    .default("system"),
  description: z.string().optional(),
  nodes: z.record(z.string(), rawNodeSchema).default({}),
  edges: z.array(rawEdgeSchema).default([]),
  layout: z.record(z.string(), positionSchema).default({}),
});

export type RawNode = z.output<typeof rawNodeSchema>;
export type RawEdge = z.output<typeof rawEdgeSchema>;
export type Position = z.output<typeof positionSchema>;
export type SystemModel = z.output<typeof systemSchema>;

export function emptySystem(name = "system"): SystemModel {
  return { version: 1, name, nodes: {}, edges: [], layout: {} };
}
