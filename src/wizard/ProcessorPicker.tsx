import React from "react";

/** "" leaves the number of guest processors to the emulator. */
export type ProcessorChoice = "" | "1" | "2";

export function processorChoice(value: unknown): ProcessorChoice {
  return value === 1 ? "1" : value === 2 ? "2" : "";
}

export function ProcessorPicker({ value, onChange, className }: {
  value: ProcessorChoice;
  onChange: (value: ProcessorChoice) => void;
  className?: string;
}) {
  return (
    <select className={className} value={value} aria-label="Processors" onChange={(e) => onChange(e.target.value as ProcessorChoice)}>
      <option value="">auto</option>
      <option value="1">1</option>
      <option value="2">2</option>
    </select>
  );
}
