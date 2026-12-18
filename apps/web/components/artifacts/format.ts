const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function formatted(value: number, format: "number" | "currency" | "percent") {
  if (format === "currency") return dollars.format(value);
  return number.format(value) + (format === "percent" ? "%" : "");
}
