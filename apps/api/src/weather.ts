import { weatherCondition, weatherLocationSchema, weatherResponseSchema, type WeatherForecast, type WeatherPreference } from "@gond/shared";

async function request(endpoint: string, params: Record<string, string>, signal: AbortSignal) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams(params).toString();
  const response = await fetch(url, { signal, redirect: "error" });
  if (!response.ok) throw new Error("Weather unavailable");
  return response.json();
}

export async function getWeather(location: string, preference: WeatherPreference, signal?: AbortSignal): Promise<WeatherForecast | string> {
  const timeout = AbortSignal.timeout(12_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const places = await request("https://geocoding-api.open-meteo.com/v1/search", { name: location, count: "1" }, stop);
    const match = weatherLocationSchema.safeParse(places?.results?.[0]);
    if (!match.success) return "Couldn't find that location. Ask for the town and state or country.";
    const place = match.data;
    const us = place.country_code === "US";
    const localUnit = us ? "F" : "C";
    const unit = preference === "auto" ? localUnit : preference;
    const data = await request("https://api.open-meteo.com/v1/forecast", {
      latitude: String(place.latitude),
      longitude: String(place.longitude),
      timezone: "auto",
      temperature_unit: unit === "F" ? "fahrenheit" : "celsius",
      wind_speed_unit: unit === "F" ? "mph" : "kmh",
      forecast_days: "6",
      current: "temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m,is_day",
      daily: "weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset",
      hourly: "temperature_2m,precipitation_probability,wind_speed_10m",
    }, stop);
    const { current, daily, hourly } = weatherResponseSchema.parse(data);
    if (current.time.slice(0, 10) !== daily.time[0] || hourly.time.some((time, i) =>
      time !== `${daily.time[Math.floor(i / 24)]}T${String(i % 24).padStart(2, "0")}:00`)) {
      return "The forecast times didn't match. Try again later.";
    }
    const area = (us && place.admin1) || place.country || place.country_code;
    return {
      place: place.name === area ? place.name : `${place.name}, ${area}`,
      unit,
      localUnit,
      time: current.time,
      daylight: Boolean(current.is_day),
      twilight: [daily.sunrise?.[0], daily.sunset?.[0]].some((edge) =>
        edge && Math.abs(Date.parse(edge + "Z") - Date.parse(current.time + "Z")) <= 45 * 60_000),
      code: current.weather_code,
      temperature: current.temperature_2m,
      humidity: current.relative_humidity_2m,
      wind: current.wind_speed_10m,
      direction: ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(current.wind_direction_10m / 45) % 8],
      days: daily.time.map((date, i) => {
        const hours = (values: number[]) => values.slice(i * 24, i * 24 + 24);
        return {
          date,
          code: daily.weather_code[i],
          high: daily.temperature_2m_max[i],
          low: daily.temperature_2m_min[i],
          temperature: hours(hourly.temperature_2m),
          rain: hours(hourly.precipitation_probability),
          wind: hours(hourly.wind_speed_10m),
        };
      }),
    };
  } catch {
    signal?.throwIfAborted();
    return "Couldn't get a complete forecast from Open-Meteo. Try again later.";
  }
}

export function weatherReport(weather: WeatherForecast) {
  const { days, code, daylight, unit, place, time, temperature, humidity, wind, direction } = weather;
  return {
    place, time, temperature, humidity, wind, direction,
    condition: weatherCondition(code, daylight),
    units: `°${unit}, ${unit === "F" ? "mph" : "km/h"}, rain and humidity in %. Local hours from 00:00 to 23:00.`,
    days: days.map(({ code, ...day }) => ({ ...day, condition: weatherCondition(code) })),
  };
}
