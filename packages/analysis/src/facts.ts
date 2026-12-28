/** What analyzer.py reports. Facts only: drift.ts judges them. */
export const FACTS_VERSION = 2;

export interface Located {
  /** Relative to the service folder: app/routes.py. */
  file: string;
  line: number;
  function?: string | null;
}

export interface FileFact {
  path: string;
  ok: boolean;
  error?: string;
  line?: number;
}

export interface RouteFact extends Located {
  method: string;
  path: string | null;
  prefix: string;
  /** Asks who is calling: a CurrentUser-like parameter, or dependencies on the route or its router. */
  auth?: boolean;
  /** Marked "# covise: public": open to anyone on purpose. */
  public?: boolean;
}

export interface UseFact extends Located {
  name: string;
}

export interface CallFact extends Located {
  /** The generated name the call goes through: gen.deps.LlmClient or gen.resources.resources.llm. */
  via: string;
  method: string | null;
  /** Literal path; f-string fields are {}. null when not a literal. */
  path: string | null;
}

export interface RawFact extends Located {
  kind: string;
  protocol: "http" | "sql" | "redis" | "s3" | "amqp" | "kafka" | "mongo" | "nats" | "search" | "cql" | "vector";
  url: string | null;
}

export interface FunctionFact extends Located {
  name: string;
  module: string;
  stub: boolean;
}

export interface ServiceFacts {
  files: FileFact[];
  routes: RouteFact[];
  /** include_router calls: routes mounted from elsewhere, so the route list is incomplete. */
  includes: Located[];
  uses: UseFact[];
  calls: CallFact[];
  raw: RawFact[];
  functions: FunctionFact[];
}

export interface Facts {
  version: number;
  libcst: string;
  services: Record<string, ServiceFacts>;
}
