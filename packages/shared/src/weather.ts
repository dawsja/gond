export type WeatherUnit = "C" | "F";
export type WeatherPreference = "auto" | WeatherUnit;

export function isWeatherPreference(value: unknown): value is WeatherPreference {
  return value === "auto" || value === "C" || value === "F";
}

export type WeatherDay = {
  date: string;
  code: number;
  high: number;
  low: number;
  temperature: number[];
  rain: number[];
  wind: number[];
};

export type WeatherForecast = {
  place: string;
  unit: WeatherUnit;
  localUnit?: WeatherUnit;
  fixedUnit?: boolean;
  time: string;
  daylight: boolean;
  twilight: boolean;
  code: number;
  temperature: number;
  humidity: number;
  wind: number;
  direction: string;
  days: WeatherDay[];
};

export function weatherInUnit(forecast: WeatherForecast, preference: WeatherPreference): WeatherForecast {
  const unit = preference === "auto" ? forecast.localUnit ?? forecast.unit : preference;
  if (forecast.fixedUnit || forecast.unit === unit) return forecast;
  const temperature = (value: number) => unit === "F" ? value * 9 / 5 + 32 : (value - 32) * 5 / 9;
  const wind = (value: number) => unit === "F" ? value / 1.609344 : value * 1.609344;
  return {
    ...forecast,
    unit,
    temperature: temperature(forecast.temperature),
    wind: wind(forecast.wind),
    days: forecast.days.map((day) => ({
      ...day,
      high: temperature(day.high),
      low: temperature(day.low),
      temperature: day.temperature.map(temperature),
      wind: day.wind.map(wind),
    })),
  };
}

export function weatherCondition(code: number, daylight = true) {
  if (code === 0) return daylight ? "Sunny" : "Clear";
  if (code === 1) return daylight ? "Mostly sunny" : "Mostly clear";
  if (code === 2) return "Partly cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Fog";
  if ([51, 53, 55].includes(code)) return "Drizzle";
  if ([56, 57, 66, 67].includes(code)) return "Freezing rain";
  if ([61, 63, 65].includes(code)) return "Rain";
  if ([71, 73, 75, 77, 85, 86].includes(code)) return "Snow";
  if ([80, 81, 82].includes(code)) return "Showers";
  if ([95, 96, 99].includes(code)) return "Thunderstorms";
  return "Mixed conditions";
}
