import { randomBytes } from "node:crypto";

export interface OtelSpanEvent {
  name: string;
  timeMs: number;
  attributes?: Record<string, string | number | boolean>;
}

export interface OtelSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: "INTERNAL" | "CLIENT" | "SERVER";
  startTimeMs: number;
  endTimeMs: number;
  status: "OK" | "ERROR";
  attributes: Record<string, string | number | boolean>;
  events: OtelSpanEvent[];
}

export interface OtelMetric {
  kind: "counter" | "gauge";
  name: string;
  value: number;
  timeMs: number;
  attributes: Record<string, string | number | boolean>;
}

export interface TelemetrySink {
  onSpan?: (span: OtelSpan) => void;
  onMetric?: (metric: OtelMetric) => void;
}

export function newTraceId(): string {
  return randomBytes(16).toString("hex");
}

export function newSpanId(): string {
  return randomBytes(8).toString("hex");
}

export function formatTraceparent(traceId: string, spanId: string): string {
  return `00-${traceId}-${spanId}-01`;
}

export class MemoryTelemetryCollector implements TelemetrySink {
  readonly spans: OtelSpan[] = [];
  readonly metrics: OtelMetric[] = [];

  onSpan = (span: OtelSpan): void => {
    this.spans.push(span);
  };

  onMetric = (metric: OtelMetric): void => {
    this.metrics.push(metric);
  };
}

export function scrubAttributes(
  attrs: Record<string, unknown>,
  redactedKeys: Set<string>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (redactedKeys.has(k)) {
      out[k] = "[REDACTED]";
    } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    } else if (v !== null && v !== undefined) {
      out[k] = JSON.stringify(v);
    }
  }
  return out;
}
