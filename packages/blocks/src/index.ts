import { createRegistry } from "@covise/core";
import { MANIFESTS } from "./manifests.js";

export * from "./manifests.js";

export const registry = createRegistry(MANIFESTS);
