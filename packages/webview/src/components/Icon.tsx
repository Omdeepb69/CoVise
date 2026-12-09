import type { ReactNode, SVGProps } from "react";
import { PROTOCOL_INFO, type Protocol, type Severity } from "@covise/core";

type IconName =
  | "gateway"
  | "service"
  | "worker"
  | "database"
  | "cache"
  | "queue"
  | "stream"
  | "bucket"
  | "external"
  | "web"
  | "saga"
  | "read-model"
  | "play"
  | "stop"
  | "generate"
  | "search"
  | "trash"
  | "close"
  | "file"
  | "code"
  | "layout"
  | "fit"
  | "chevron"
  | "check"
  | "spinner"
  | "arrow"
  | "restart"
  | "fault"
  | "activity"
  | "replay"
  | "pause"
  | "stepBack"
  | "stepForward"
  | "logs"
  | "trace"
  | "live"
  | "chevronDown";

const paths: Record<IconName, ReactNode> = {
  "read-model": (
    <>
      <path d="M2 3.5h7M2 6.5h7M2 9.5h4" />
      <path d="M9.5 9a2.5 2.5 0 1 0 0 .01M11.3 10.8 14 13.5" />
    </>
  ),
  saga: (
    <>
      <circle cx="3.5" cy="8" r="1.5" />
      <circle cx="8" cy="8" r="1.5" />
      <circle cx="12.5" cy="8" r="1.5" />
      <path d="M5 8h1.5M9.5 8H11M12.5 6.5c0-2.5-9-2.5-9 0" />
    </>
  ),
  web: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M2 6h12M4.25 4.5h.01M6 4.5h.01" />
    </>
  ),
  gateway: (
    <>
      <path d="M2.5 8h4" />
      <path d="M9.5 4.5 13.5 3M9.5 8h4M9.5 11.5l4 1.5" />
      <rect x="6.5" y="5" width="3" height="6" rx="1" />
    </>
  ),
  service: (
    <>
      <rect x="2.5" y="3" width="11" height="10" rx="2" />
      <path d="M5.5 6.5 7 8l-1.5 1.5M8.5 10h2" />
    </>
  ),
  worker: (
    <>
      <circle cx="8" cy="8" r="2" />
      <path d="M8 2.5v2M8 11.5v2M2.5 8h2M11.5 8h2M4.1 4.1l1.4 1.4M10.5 10.5l1.4 1.4M4.1 11.9l1.4-1.4M10.5 5.5l1.4-1.4" />
    </>
  ),
  database: (
    <>
      <ellipse cx="8" cy="4" rx="5" ry="1.8" />
      <path d="M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8" />
    </>
  ),
  cache: <path d="M9 2.5 4 9h3.5L7 13.5 12 7H8.5z" />,
  queue: (
    <>
      <rect x="2.5" y="5" width="3" height="6" rx="0.8" />
      <rect x="6.5" y="5" width="3" height="6" rx="0.8" />
      <path d="M10.5 8h3M12 6.5 13.5 8 12 9.5" />
    </>
  ),
  stream: (
    <>
      <path d="M2.5 5h11M2.5 8h11M2.5 11h11" />
      <path d="M5 4v2M9 7v2M7 10v2M12 4v2" />
    </>
  ),
  bucket: (
    <>
      <path d="M3 4.5h10l-1.2 8.2a1 1 0 0 1-1 .8H5.2a1 1 0 0 1-1-.8z" />
      <ellipse cx="8" cy="4.5" rx="5" ry="1.5" />
    </>
  ),
  external: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M2.5 8h11M8 2.5c-1.6 1.6-2.3 3.4-2.3 5.5s.7 3.9 2.3 5.5M8 2.5c1.6 1.6 2.3 3.4 2.3 5.5s-.7 3.9-2.3 5.5" />
    </>
  ),
  play: <path d="M5.5 3.8v8.4a.5.5 0 0 0 .77.42l6.4-4.2a.5.5 0 0 0 0-.84l-6.4-4.2a.5.5 0 0 0-.77.42z" />,
  stop: <rect x="4" y="4" width="8" height="8" rx="1.5" />,
  generate: (
    <>
      <path d="M7 2.5 8.3 6 11.8 7.3 8.3 8.6 7 12.1 5.7 8.6 2.2 7.3 5.7 6z" />
      <path d="M12 10.5v3M10.5 12h3" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4" />
      <path d="m10 10 3.5 3.5" />
    </>
  ),
  trash: <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.1a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.1" />,
  close: <path d="m4 4 8 8M12 4l-8 8" />,
  file: (
    <>
      <path d="M4 2.5h5l3 3v8H4z" />
      <path d="M9 2.5v3h3" />
    </>
  ),
  code: <path d="M6 4.5 2.5 8 6 11.5M10 4.5l3.5 3.5-3.5 3.5" />,
  layout: (
    <>
      <rect x="2.5" y="2.5" width="4" height="4" rx="1" />
      <rect x="9.5" y="2.5" width="4" height="4" rx="1" />
      <rect x="6" y="9.5" width="4" height="4" rx="1" />
      <path d="M4.5 6.5v1.5H8v1.5M11.5 6.5v1.5H8" />
    </>
  ),
  fit: <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />,
  chevron: <path d="m6 4 4 4-4 4" />,
  check: <path d="m3.5 8.5 3 3 6-7" />,
  spinner: <path d="M8 2.5a5.5 5.5 0 1 1-5.5 5.5" />,
  arrow: <path d="M3 8h10M9.5 4.5 13 8l-3.5 3.5" />,
  restart: <path d="M13 8a5 5 0 1 1-1.46-3.54M13 2.5v3h-3" />,
  fault: <path d="M9 2.5 4 9h3.5L7 13.5 12 7H8.5z" />,
  activity: <path d="M1.5 8.5h2.5l2-5 3 9 2-4h3.5" />,
  replay: (
    <>
      <path d="M2.8 8a5.2 5.2 0 1 0 1.6-3.75M2.5 2.5v3h3" />
      <path d="M7 6v4l3-2z" fill="currentColor" stroke="none" />
    </>
  ),
  pause: <path d="M5.5 3.5v9M10.5 3.5v9" />,
  stepBack: <path d="M4 3.5v9M12 4 6.5 8 12 12z" />,
  stepForward: <path d="M12 3.5v9M4 4l5.5 4L4 12z" />,
  logs: <path d="M3 4h10M3 7h10M3 10h6M3 13h8" />,
  trace: <path d="M2.5 3.5h6M4.5 6.5h7M6.5 9.5h4M8.5 12.5h5" />,
  live: (
    <>
      <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" />
      <path d="M4.8 4.8a4.5 4.5 0 0 0 0 6.4M11.2 4.8a4.5 4.5 0 0 1 0 6.4" />
    </>
  ),
  chevronDown: <path d="m4 6 4 4 4-4" />,
};

export function Icon({ name, size = 16, ...props }: { name: IconName; size?: number } & SVGProps<SVGSVGElement>) {
  const filled = name === "play" || name === "stop";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill={filled ? "currentColor" : "none"}
      stroke={filled ? "none" : "currentColor"}
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      {paths[name]}
    </svg>
  );
}

export type { IconName };

export function ProtocolGlyph({ protocol, size = 8 }: { protocol: Protocol; size?: number }) {
  const shape = PROTOCOL_INFO[protocol].glyph;
  return (
    <svg width={size} height={size} viewBox="0 0 8 8" aria-hidden="true" className={`glyph glyph-${protocol}`}>
      {shape === "circle" && <circle cx="4" cy="4" r="3.2" />}
      {shape === "diamond" && <path d="M4 0.6 7.4 4 4 7.4 0.6 4z" />}
      {shape === "triangle" && <path d="M4 0.8 7.4 7H0.6z" />}
      {shape === "square" && <rect x="1" y="1" width="6" height="6" rx="1" />}
    </svg>
  );
}

export function SeverityIcon({ severity, size = 14 }: { severity: Severity; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" className={`severity severity-${severity}`}>
      {severity === "error" && (
        <>
          <circle cx="8" cy="8" r="6.5" fill="currentColor" />
          <path d="m5.6 5.6 4.8 4.8M10.4 5.6l-4.8 4.8" stroke="var(--bg)" strokeWidth="1.6" strokeLinecap="round" />
        </>
      )}
      {severity === "warning" && (
        <>
          <path d="M8 1.8 14.6 13.4H1.4z" fill="currentColor" strokeLinejoin="round" />
          <path d="M8 6v3.6" stroke="var(--bg)" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="8" cy="11.6" r="0.9" fill="var(--bg)" />
        </>
      )}
      {severity === "info" && (
        <>
          <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M8 7.2v4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="8" cy="5" r="0.9" fill="currentColor" />
        </>
      )}
    </svg>
  );
}
