// Codex output schemas must be strict: every object closed (additionalProperties: false) and
// all its properties required. Optional properties are sent as nullable, and their nulls are
// removed from the answer, so callers keep writing ordinary JSON schemas.
// Limits: nulls are not removed behind $ref or anyOf, and free-form maps
// (additionalProperties as a schema) are left as is, which the service rejects.
import type { JsonSchema } from "./contract.mts";

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
const mapValues = (node: Node, f: (value: unknown) => unknown): Node =>
  Object.fromEntries(Object.entries(node).map(([key, value]) => [key, f(value)]));
const requiredKeys = (schema: Node): string[] => (Array.isArray(schema.required) ? (schema.required as string[]) : []);

export function toStrictSchema(schema: JsonSchema): JsonSchema {
  return strict(schema) as JsonSchema;
}

function strict(schema: unknown): unknown {
  if (!isNode(schema)) return schema;
  const out: Node = { ...schema };
  if (schema.items !== undefined) out.items = strict(schema.items);
  if (Array.isArray(schema.anyOf)) out.anyOf = schema.anyOf.map(strict);
  for (const key of ["$defs", "definitions"]) if (isNode(schema[key])) out[key] = mapValues(schema[key], strict);

  const isObject = isNode(schema.properties) || schema.type === "object" ||
    (Array.isArray(schema.type) && schema.type.includes("object"));
  if (!isObject || isNode(schema.additionalProperties)) return out;
  const properties = isNode(schema.properties) ? schema.properties : {};
  const required = requiredKeys(schema);
  out.properties = Object.fromEntries(Object.entries(properties).map(([key, property]) =>
    [key, required.includes(key) ? strict(property) : nullable(strict(property))]));
  out.required = Object.keys(properties);
  out.additionalProperties = false;
  return out;
}

function acceptsNull(schema: unknown): boolean {
  if (!isNode(schema)) return false;
  if (Array.isArray(schema.anyOf)) return schema.anyOf.some(acceptsNull);
  if (Array.isArray(schema.enum) && !schema.enum.includes(null)) return false;
  if ("const" in schema) return schema.const === null;
  return Array.isArray(schema.type) ? schema.type.includes("null") : schema.type === "null";
}

function nullable(schema: unknown): unknown {
  if (acceptsNull(schema)) return schema;
  if (isNode(schema) && schema.type !== undefined && !("const" in schema)) {
    const out: Node = { ...schema, type: [schema.type, "null"].flat() };
    if (Array.isArray(schema.enum)) out.enum = [...schema.enum, null];
    return out;
  }
  return { anyOf: [schema, { type: "null" }] };
}

/** Removes the nulls that stand for omitted optional properties of the original schema. */
export function dropOptionalNulls(value: unknown, schema: unknown): unknown {
  if (!isNode(schema)) return value;
  if (Array.isArray(value)) return value.map((item) => dropOptionalNulls(item, schema.items));
  if (!isNode(value) || !isNode(schema.properties)) return value;
  const properties = schema.properties;
  const required = requiredKeys(schema);
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    if (!Object.hasOwn(properties, key)) return [[key, item]];
    if (item === null && !required.includes(key) && !acceptsNull(properties[key])) return [];
    return [[key, dropOptionalNulls(item, properties[key])]];
  }));
}
