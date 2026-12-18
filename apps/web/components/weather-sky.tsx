import { useEffect, useRef } from "react";
import { weatherCondition, type WeatherForecast } from "@gond/shared";

export function weatherScene({ code, daylight, twilight }: WeatherForecast) {
  const condition = weatherCondition(code, daylight);
  if (condition === "Thunderstorms") return { sky: "storm", precipitation: "downpour" } as const;
  if (condition === "Snow") return { sky: "overcast", precipitation: "snow" } as const;
  if (["Rain", "Freezing rain", "Showers", "Drizzle"].includes(condition)) {
    const heavy = code === 65 || code === 67 || code === 82;
    return { sky: heavy ? "storm" : "overcast", precipitation: heavy ? "downpour" : "rain" } as const;
  }
  if (code >= 3) return { sky: "overcast" };
  if (twilight) return { sky: "twilight" };
  if (!daylight) return { sky: "night" };
  return { sky: code === 0 ? "clear" : "clouds" };
}

type Precipitation = NonNullable<ReturnType<typeof weatherScene>["precipitation"]>;

function streaks(count: number, length: number, seed: number) {
  let path = "";
  for (let i = 0; i < count; i++) {
    seed = (seed * 16807) % 2147483647;
    const x = seed % 960 - 180;
    const y = Math.floor(seed / 960) % 360;
    path += `M${x} ${y}v${length} M${x} ${y - 360}v${length} `;
  }
  return path;
}

const layers = {
  rain: [streaks(125, 7, 31), streaks(70, 12, 17)],
  downpour: [streaks(230, 11, 31), streaks(140, 18, 17)],
  snow: [streaks(100, 0.1, 31), streaks(52, 0.1, 17)],
};

export function PrecipitationLayer({ kind, forecast, paused }: { kind: Precipitation; forecast: WeatherForecast; paused: boolean }) {
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => node.toggleAttribute("data-visible", entry.isIntersecting));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const wind = forecast.wind * (forecast.unit === "F" ? 1.609 : 1);
  const tilt = Math.min(24, wind * 0.65) * (forecast.direction.includes("W") ? 1 : forecast.direction.includes("E") ? -1 : 0);
  const snow = kind === "snow";
  return (
    <svg ref={ref} aria-hidden="true" className="forecast-fall pointer-events-none absolute inset-0 -z-10 size-full"
      viewBox="0 0 600 360" preserveAspectRatio="xMidYMid slice" data-paused={paused || undefined} stroke="currentColor" strokeLinecap="round">
      <g transform={`skewX(${tilt})`}>
        {layers[kind].map((path, i) => (
          <path key={i} d={path} strokeWidth={snow ? 1.8 + i : 0.8 + i * 0.3} opacity={snow ? 0.5 : 0.24}
            style={{ animationDuration: snow ? (i ? "6s" : "9s") : (i ? "0.72s" : "1.1s") }} />
        ))}
      </g>
    </svg>
  );
}
