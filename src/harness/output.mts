// Structured output: parse the final text as JSON and check it against the schema's top level.
// Not a JSON Schema validator: only type, required and each property's basic type.
import { HarnessError, type JsonSchema } from "./contract.mts";

export function parseStructuredOutput(text: string, schema: JsonSchema): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    const fenced = [...text.matchAll(/^[ \t]*```(?:json)?[ \t]*\n([\s\S]*?)\n[ \t]*```[ \t]*$/gim)].at(-1);
    try {
      if (!fenced) throw new Error("no JSON found");
      value = JSON.parse(fenced[1]!);
    } catch (error) {
      throw invalid("Structured output is not valid JSON", text, error);
    }
  }
  validateOutput(value, schema, text);
  return value;
}

/** Also for output the provider already parsed. Throws HarnessError invalid_output. */
export function validateOutput(value: unknown, schema: JsonSchema, text = JSON.stringify(value) ?? ""): void {
  if (!matchesType(value, schema.type)) throw invalid(`Structured output is not of type ${String(schema.type)}`, text);
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const properties = (schema.properties ?? {}) as Record<string, { type?: unknown } | undefined>;
  if (!isObject(value)) {
    if (required.length) throw invalid("Structured output is not an object", text);
    return;
  }
  const missing = required.filter((key) => !Object.hasOwn(value, key));
  if (missing.length) throw invalid(`Structured output is missing: ${missing.join(", ")}`, text);
  for (const [key, property] of Object.entries(properties)) {
    if (Object.hasOwn(value, key) && !matchesType(value[key], property?.type)) {
      throw invalid(`Structured output key "${key}" is not of type ${String(property?.type)}`, text);
    }
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function matchesType(value: unknown, type: unknown): boolean {
  if (type === undefined) return true;
  if (Array.isArray(type)) return type.some((t) => matchesType(value, t));
  switch (type) {
    case "object": return isObject(value);
    case "array": return Array.isArray(value);
    case "integer": return Number.isInteger(value);
    case "null": return value === null;
    default: return typeof value === type;
  }
}

function invalid(message: string, text: string, cause?: unknown): HarnessError {
  return new HarnessError("invalid_output", message, { diagnostic: `${message}\n${text.slice(-4000)}`, cause });
}
