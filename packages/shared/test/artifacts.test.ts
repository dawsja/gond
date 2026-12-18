import { expect, test } from "bun:test";
import { calculate, calculatorSchema, dashboardSchema } from "../src/index.ts";

test("calculators resolve only declared fields and bounded arithmetic", () => {
  const field = { field: "cost" };
  const expression = { op: "*", left: field, right: 4 };
  const data = { inputs: [{ id: "cost", label: "Cost", value: 12, min: 1 }], outputs: [{ label: "Total", expression }] };
  const parsed = calculatorSchema.parse(data);
  const values = new Map([["cost", 12]]);
  expect(calculate(parsed.outputs[0].expression, values)).toBe(48);
  expect(calculate({ op: "/", left: field, right: 0 }, values)).toBeNull();
  expect(calculate({ op: "*", left: Number.MAX_VALUE, right: 10 }, values)).toBeNull();
  let deep: unknown = field;
  for (let i = 0; i < 20; i++) deep = { op: "+", left: deep, right: 1 };
  for (const invalid of ["cost * 4", { field: "unknown" }, { ...expression, op: "eval" }, deep, Infinity, null]) {
    expect(calculatorSchema.safeParse({ ...data, outputs: [{ label: "A", expression: invalid }] }).success).toBe(false);
  }
  expect(calculatorSchema.safeParse({ ...data, inputs: [...data.inputs, ...data.inputs] }).success).toBe(false);
  expect(calculatorSchema.safeParse({ ...data, inputs: [{ ...data.inputs[0], value: 0 }] }).success).toBe(false);
});

test("dashboard schemas reject unknown configuration, invalid series and oversized data", () => {
  const panel = { type: "line", title: "Activity", labels: ["One", "Two"], series: [{ label: "A", values: [1, 2] }] };
  expect(dashboardSchema.safeParse({ panels: [panel] }).success).toBe(true);
  for (const bad of [{ options: {} }, { labels: ["One"] }, { series: [{ label: "A", values: [1, NaN] }] }, { type: "js" }, { series: [...panel.series, ...panel.series] }]) {
    expect(dashboardSchema.safeParse({ panels: [{ ...panel, ...bad }] }).success).toBe(false);
  }
  const many = { ...panel, labels: Array(501).fill("x"), series: [{ label: "A", values: Array(501).fill(1) }] };
  expect(dashboardSchema.safeParse({ panels: [many, many] }).success).toBe(false);
});
