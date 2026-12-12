export type FileOwner = "generated" | "scaffold";

export interface AppendIfMissing {
  marker: string;
  text: string;
}

export interface GeneratedFile {
  path: string;
  content: string;
  owner: FileOwner;
  appendIfMissing?: AppendIfMissing[];
}

export interface ComposeHealthcheck {
  test: string[];
  interval?: string;
  timeout?: string;
  retries?: number;
  start_period?: string;
}

export interface ComposeService {
  image?: string;
  hostname?: string;
  user?: string;
  build?: { context: string };
  command?: string[] | string;
  entrypoint?: string[];
  environment?: Record<string, string>;
  ports?: string[];
  volumes?: string[];
  extra_hosts?: string[];
  depends_on?: Record<string, { condition: "service_healthy" | "service_started" | "service_completed_successfully" }>;
  healthcheck?: ComposeHealthcheck;
  restart?: string;
  labels?: Record<string, string>;
  deploy?: { replicas?: number; resources?: { limits?: { memory?: string } } };
  stop_grace_period?: string;
  read_only?: boolean;
  tmpfs?: string[];
  cap_drop?: string[];
  security_opt?: string[];
}

export interface BlockOutput {
  services: Record<string, ComposeService>;
  volumes?: string[];
  files: GeneratedFile[];
}
