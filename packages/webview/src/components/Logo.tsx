import { useId } from "react";

/**
 * The Covise mark: an open ring (C, a lens on the system) around two blocks whose connections
 * converge on a third (V, a diagram). The packet at the ring's edge pulses when animated.
 */
export function Logo({ size = 18, animated = false, title }: { size?: number; animated?: boolean; title?: string }) {
  const id = useId().replace(/:/g, "");
  const ring = `${id}-ring`;
  const core = `${id}-core`;
  return (
    <svg
      className={animated ? "logo logo-animated" : "logo"}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
    >
      <defs>
        <linearGradient id={ring} x1="0.8" y1="1" x2="0.8" y2="0">
          <stop offset="0" stopColor="#06b6d4" />
          <stop offset="0.5" stopColor="#8b5cf6" />
          <stop offset="1" stopColor="#ec4899" />
        </linearGradient>
        <linearGradient id={core} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#8b5cf6" />
          <stop offset="1" stopColor="#ec4899" />
        </linearGradient>
      </defs>
      <path d="M24.2 24.2 A11.5 11.5 0 1 1 24.2 7.8" fill="none" stroke={`url(#${ring})`} strokeWidth="3.4" strokeLinecap="round" />
      <circle className="logo-packet" cx="25.2" cy="8.6" r="2.6" fill="#ec4899" />
      <path
        className="logo-edges"
        d="M11.5 12 C11.5 16.5 16 15.5 16 18.5 M20.5 12 C20.5 16.5 16 15.5 16 18.5"
        fill="none"
        stroke="#06b6d4"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <rect x="8.5" y="7.5" width="6" height="6" rx="1.8" fill="#06b6d4" />
      <rect x="17.5" y="7.5" width="6" height="6" rx="1.8" fill="#06b6d4" />
      <rect x="12.5" y="18" width="7" height="7" rx="2" fill={`url(#${core})`} />
    </svg>
  );
}
