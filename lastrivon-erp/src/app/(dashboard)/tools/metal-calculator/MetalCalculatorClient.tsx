"use client";

import { useMemo, useState } from "react";
import { PageHeader, Field, Input, Select, Card } from "@/components/ui";
import { fmtMoney } from "@/lib/format";

const METALS: [string, number][] = [
  ["MS (Mild Steel)", 7.85], ["SS 304", 7.93], ["SS 316", 8.0], ["SS 410", 7.74],
  ["EN8", 7.85], ["EN19", 7.85], ["Cast Iron", 7.2], ["Brass", 8.5],
  ["Copper", 8.96], ["Aluminium", 2.70], ["GI", 7.9],
];

type Shape = { key: string; label: string; dims: [string, string, string][]; vol: (d: number[]) => number };

const SHAPES: Shape[] = [
  { key: "roundbar", label: "Round Bar", dims: [["Diameter (mm)", "D", "50"], ["Length (mm)", "L", "1000"], ["", "", ""]], vol: ([D, L]) => Math.PI * (D / 2) ** 2 * L },
  { key: "hexbar", label: "Hex Bar", dims: [["Across flats (mm)", "A", "46"], ["Length (mm)", "L", "1000"], ["", "", ""]], vol: ([A, L]) => (Math.sqrt(3) / 2) * A * A * L },
  { key: "squarebar", label: "Square Bar", dims: [["Side (mm)", "A", "25"], ["Length (mm)", "L", "1000"], ["", "", ""]], vol: ([A, L]) => A * A * L },
  { key: "flatbar", label: "Flat Bar", dims: [["Width (mm)", "W", "50"], ["Thickness (mm)", "T", "6"], ["Length (mm)", "L", "6000"]], vol: ([W, T, L]) => W * T * L },
  { key: "pipe", label: "Pipe / Tube (round)", dims: [["Outer dia (mm)", "OD", "60.3"], ["Wall thickness (mm)", "T", "5"], ["Length (mm)", "L", "6000"]], vol: ([OD, T, L]) => Math.PI * Math.max(0, OD - T) * T * L },
  { key: "sqtube", label: "Square Tube", dims: [["Outer width (mm)", "W", "40"], ["Wall thickness (mm)", "T", "2"], ["Length (mm)", "L", "6000"]], vol: ([W, T, L]) => 4 * T * Math.max(0, W - T) * L },
  { key: "plate", label: "Plate / Sheet", dims: [["Width (mm)", "W", "1250"], ["Thickness (mm)", "T", "12"], ["Length (mm)", "L", "2500"]], vol: ([W, T, L]) => W * T * L },
  { key: "ring", label: "Ring / Flange blank", dims: [["Outer dia (mm)", "OD", "165"], ["Bore dia (mm)", "ID", "92"], ["Thickness (mm)", "T", "18"]], vol: ([OD, ID, T]) => (Math.PI / 4) * Math.max(0, OD * OD - ID * ID) * T },
  { key: "angle", label: "Angle (1 m length)", dims: [["Flange A (mm)", "A", "50"], ["Flange B (mm)", "B", "50"], ["Thickness (mm)", "T", "6"]], vol: ([A, B, T]) => Math.max(0, A + B - T) * T * 1000 },
];

export function MetalCalculatorClient() {
  const [shapeKey, setShapeKey] = useState("roundbar");
  const shape = SHAPES.find((s) => s.key === shapeKey)!;
  const [dims, setDims] = useState<Record<string, string>>({});
  const [metal, setMetal] = useState(METALS[0][0]);
  const [rate, setRate] = useState("95");
  const [qty, setQty] = useState("1");

  const result = useMemo(() => {
    const d = shape.dims
      .map(([, , def]) => Math.max(0, Number(dims[shape.key + def] ?? def) || 0))
      .slice(0, shape.dims.filter((x) => x[1]).length);
    const density = METALS.find((m) => m[0] === metal)?.[1] ?? 7.85;
    try {
      const volMm3 = Math.max(0, shape.vol(d));
      const weightKg = (volMm3 * density) / 1_000_000; // mm³ × g/cm³ → kg
      const total = weightKg * Math.max(0, Number(qty || 0) || 0);
      const price = total * Math.max(0, Number(rate || 0) || 0);
      return { weightKg: total, price, volMm3 };
    } catch { return null; }
  }, [shape, dims, metal, rate, qty]);

  function setDim(def: string, v: string) { setDims((s) => ({ ...s, [shape.key + def]: v })); }
  function getDim(def: string, fallback: string) { return dims[shape.key + def] ?? fallback; }

  return (
    <div>
      <PageHeader title="Metal Calculator" subtitle="Weight and price of raw-metal shapes — ported from the UTech ERP tool chain" />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card title="Shape & metal" className="lg:col-span-1">
          <div className="space-y-3">
            <Field label="Shape">
              <Select value={shapeKey} onChange={(e) => setShapeKey(e.target.value)}>
                {SHAPES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
              </Select>
            </Field>
            <Field label="Metal">
              <Select value={metal} onChange={(e) => setMetal(e.target.value)}>
                {METALS.map(([m]) => <option key={m} value={m}>{m}</option>)}
              </Select>
            </Field>
            <Field label="Quantity (pieces)">
              <Input type="number" min="0" value={qty} onChange={(e) => setQty(e.target.value)} />
            </Field>
          </div>
        </Card>
        <Card title="Dimensions" className="lg:col-span-1">
          <div className="space-y-3">
            {shape.dims.filter((x) => x[1]).map(([label, def, fallback]) => (
              <Field key={def} label={label}>
                <Input type="number" min="0" step="any" value={getDim(def, fallback)}
                  onChange={(e) => setDim(def, e.target.value)} />
              </Field>
            ))}
          </div>
        </Card>
        <Card title="Result" className="lg:col-span-1">
          <div className="space-y-4">
            <div className="rounded-lg bg-indigo-50 p-4 text-center ring-1 ring-indigo-100">
              <div className="text-xs font-medium text-indigo-700">Total weight</div>
              <div className="mt-1 text-3xl font-bold text-indigo-900">
                {result ? `${result.weightKg.toFixed(2)} kg` : "—"}
              </div>
            </div>
            <Field label="Rate (₹ per kg)">
              <Input type="number" min="0" step="any" value={rate} onChange={(e) => setRate(e.target.value)} />
            </Field>
            <div className="rounded-lg bg-emerald-50 p-4 text-center ring-1 ring-emerald-100">
              <div className="text-xs font-medium text-emerald-700">Estimated material cost</div>
              <div className="mt-1 text-2xl font-bold text-emerald-900">
                {result ? fmtMoney(result.price) : "—"}
              </div>
            </div>
            <p className="text-[11px] leading-4 text-slate-400">
              Weight = volume (mm³) × density (g/cm³) ÷ 1,000,000 → kg. The angle shape assumes a fixed 1 m length.
            </p>
          </div>
        </Card>
      </div>
    </div>
  );
}
