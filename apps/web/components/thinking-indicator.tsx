"use client";

import { DEFAULT_THINKING_ANIMATION, type ThinkingAnimation } from "@gond/shared";
import { createContext, useContext, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import styles from "./thinking-indicator.module.css";

const AnimationContext = createContext<ThinkingAnimation>(DEFAULT_THINKING_ANIMATION);

export function ThinkingAnimationProvider({ animation, children }: { animation: ThinkingAnimation; children: ReactNode }) {
  return <AnimationContext.Provider value={animation}>{children}</AnimationContext.Provider>;
}

export function animationLabel(name: ThinkingAnimation) {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

type Grid = "cascade" | "matrix" | "radar";

const loop = "M12 12C9 8 7.8 6.6 5.6 6.6a4.2 5.4 0 1 0 0 10.8C10 17.4 14 6.6 18.4 6.6a4.2 5.4 0 1 1 0 10.8C16.2 17.4 15 16 12 12Z";

function phase(name: Grid, x: number, y: number) {
  const dx = x - 2, dy = y - 2;
  switch (name) {
    case "cascade": return (x + 4 - y) / 11;
    case "matrix": return (x + y * 3) / 9;
    case "radar": return Math.hypot(dx, dy) > 2.5 ? null : Math.atan2(dy, dx) / (2 * Math.PI);
  }
}

function Pixels({ name }: { name: Grid }) {
  const n = name === "matrix" ? 3 : 5;
  const duration = name === "matrix" ? 1350 : 1800;
  const pitch = name === "matrix" ? 5.75 : 22 / n;
  const side = pitch * 0.74;
  const offset = (24 - pitch * (n - 1) - side) / 2;
  return (
    <g className={styles.pixels}>
      {Array.from({ length: n * n }, (_, i) => {
        const x = i % n, y = Math.floor(i / n);
        const at = phase(name, x, y);
        if (at === null) return null;
        return (
          <rect key={i} x={offset + x * pitch} y={offset + y * pitch} width={side} height={side} rx="0.45" className={styles.pixel}
            style={{ animationDuration: `${duration}ms`, animationDelay: `${(at - 1.5) * duration}ms` }} />
        );
      })}
    </g>
  );
}

function Shape({ name }: { name: ThinkingAnimation }) {
  switch (name) {
    case "bounce":
      return [4, 12, 20].map((x, index) => (
        <circle key={x} cx={x} cy="12" r="2.75" className={styles.dot} style={{ animationDelay: `${index * 140 - 1120}ms` }} />
      ));
    case "wave":
      return [5, 7, 9, 7, 5].map((h, i) => (
        <rect key={i} x={1.5 + i * 4.5} y={12 - h} width="3" height={2 * h} rx="1.5" className={styles.bar} style={{ animationDelay: `${i * 105 - 900}ms` }} />
      ));
    case "orbit":
      return (
        <g className={styles.orbit}>
          {[0, 120, 240].map((angle, i) => (
            <g key={angle} transform={`rotate(${angle} 12 12)`}>
              <circle cx="12" cy="4.8" r="3.2" opacity={1 - i * 0.23} className={styles.satellite} />
            </g>
          ))}
        </g>
      );
    case "sweep":
      return (
        <g fill="none" stroke="currentColor" strokeWidth="2.6">
          <circle cx="12" cy="12" r="9" opacity=".15" />
          <circle cx="12" cy="12" r="9" strokeLinecap="round" strokeDasharray="22 57" className={styles.sweep} />
        </g>
      );
    case "tiles":
      return (
        <g className={styles.tiles}>
          {[0, 90, 180, 270].map((angle) => (
            <g key={angle} transform={`rotate(${angle} 12 12)`}>
              <rect x="3" y="3" width="8" height="8" rx="2.5" className={styles.tile} />
            </g>
          ))}
        </g>
      );
    case "loop":
      return (
        <g fill="none" stroke="currentColor" strokeWidth="2.45" strokeLinecap="round">
          <path d={loop} opacity=".18" />
          <path d={loop} pathLength="100" strokeDasharray="36 64" className={styles.loop} />
        </g>
      );
    case "bloom":
      return Array.from({ length: 8 }, (_, i) => (
        <g key={i} transform={`rotate(${45 * i} 12 12)`}>
          <ellipse cx="12" cy="4.8" rx="1.95" ry="3.8" className={styles.petal} style={{ animationDelay: `${i * 150 - 1200}ms` }} />
        </g>
      ));
    default:
      return <Pixels name={name} />;
  }
}

export function ThinkingIndicator({ animation, className }: { animation?: ThinkingAnimation; className?: string }) {
  const selected = useContext(AnimationContext);
  const name = animation ?? selected ?? DEFAULT_THINKING_ANIMATION;
  return (
    <svg aria-hidden="true" data-slot="thinking-indicator" data-animation={name} className={cn(styles.indicator, "size-[22px] shrink-0", className)} viewBox="0 0 24 24" fill="currentColor">
      <Shape name={name} />
    </svg>
  );
}
