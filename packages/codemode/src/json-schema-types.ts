import type { JSONSchema7, JSONSchema7Definition } from "json-schema";
import {
  sanitizeToolName,
  toPascalCase,
  escapeJsDoc,
  escapeStringLiteral,
  quoteProp
} from "./utils";

export interface RefAliasCollector {
  /** Maps canonical schema signature -> emitted TS alias name for cross-tool dedup. */
  bySignature: Map<string, string>;
  /** Maps resolved schema object identity -> assigned TS alias name (also guards recursion). */
  byObject: Map<object, string>;
  /** Allocated identifier names to avoid collisions across tools and global TS types. */
  usedNames: Set<string>;
  /** Emitted `type Alias = ...` declarations in deterministic order. */
  declarations: string[];
  /** When true, emit named aliases for all `$ref` targets; otherwise only hoist recursive refs. */
  hoistAll: boolean;
  /** Objects discovered to participate in a recursive cycle (used when hoistAll is false). */
  recursiveTargets: Set<object>;
}

export interface ConversionContext {
  root: JSONSchema7;
  depth: number;
  seen: Set<unknown>;
  maxDepth: number;
  refAliases?: RefAliasCollector;
}

const RESERVED_TYPE_NAMES = new Set([
  "any",
  "Array",
  "bigint",
  "boolean",
  "never",
  "null",
  "number",
  "object",
  "Promise",
  "Record",
  "string",
  "symbol",
  "undefined",
  "unknown",
  "void"
]);

function createRefAliasCollector(
  hoistAll: boolean,
  initialUsedNames?: Iterable<string>
): RefAliasCollector {
  const usedNames = new Set<string>(RESERVED_TYPE_NAMES);
  if (initialUsedNames) {
    for (const name of initialUsedNames) {
      usedNames.add(name);
    }
  }
  return {
    bySignature: new Map(),
    byObject: new Map(),
    usedNames,
    declarations: [],
    hoistAll,
    recursiveTargets: new Set()
  };
}

function allocateRefTypeName(
  ref: string,
  collector: RefAliasCollector
): string {
  const rawSegment =
    ref === "#"
      ? "Root"
      : (ref
          .slice(2)
          .split("/")
          .pop()
          ?.replace(/~1/g, "/")
          .replace(/~0/g, "~") ?? "Ref");
  let base = toPascalCase(sanitizeToolName(rawSegment));
  if (!base || base === "_") base = "Ref";
  let candidate = base;
  let counter = 2;
  while (collector.usedNames.has(candidate)) {
    candidate = `${base}${counter++}`;
  }
  collector.usedNames.add(candidate);
  return candidate;
}

/**
 * Produce a cycle-safe canonical signature for a resolved schema so identical
 * `$defs` / `definitions` targets deduplicate across tools even when recursive.
 */
function canonicalSchemaKey(
  value: unknown,
  root: JSONSchema7,
  refStack: Map<string, number> = new Map(),
  objStack: Set<object> = new Set()
): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (objStack.has(value)) {
    return '{"$cycle":true}';
  }
  objStack.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((v) => canonicalSchemaKey(v, root, refStack, objStack)).join(",")}]`;
    }
    const rec = value as Record<string, unknown>;
    if (typeof rec.$ref === "string") {
      const ref = rec.$ref;
      const existingIdx = refStack.get(ref);
      if (existingIdx !== undefined) {
        return `{"$self":${existingIdx}}`;
      }
      const resolved = resolveRef(ref, root);
      if (resolved !== null) {
        refStack.set(ref, refStack.size);
        try {
          const targetKey = canonicalSchemaKey(
            resolved,
            root,
            refStack,
            objStack
          );
          const nullable = rec.nullable === true ? ',"nullable":true' : "";
          return `{"$refTarget":${targetKey}${nullable}}`;
        } finally {
          refStack.delete(ref);
        }
      }
    }
    const entries = Object.keys(rec)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonicalSchemaKey(rec[k], root, refStack, objStack)}`
      );
    return `{${entries.join(",")}}`;
  } finally {
    objStack.delete(value);
  }
}

/**
 * Resolve an internal JSON Pointer $ref (e.g. #/definitions/Foo) against the root schema.
 * Returns null for external URLs or unresolvable paths.
 */
function resolveRef(
  ref: string,
  root: JSONSchema7
): JSONSchema7Definition | null {
  // "#" is a valid self-reference to the root schema
  if (ref === "#") return root;

  if (!ref.startsWith("#/")) return null;

  const segments = ref
    .slice(2)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));

  let current: unknown = root;
  for (const seg of segments) {
    if (current === null || typeof current !== "object") return null;
    current = (current as Record<string, unknown>)[seg];
    if (current === undefined) return null;
  }

  // Allow both object schemas and boolean schemas (true = any, false = never)
  if (typeof current === "boolean") return current;
  if (current === null || typeof current !== "object") return null;
  return current as JSONSchema7;
}

/**
 * Apply OpenAPI 3.0 `nullable: true` to a type result.
 */
function applyNullable(result: string, schema: unknown): string {
  if (
    result !== "unknown" &&
    result !== "never" &&
    (schema as Record<string, unknown>)?.nullable === true
  ) {
    return `${result} | null`;
  }
  return result;
}

/**
 * Report whether a generated type has a `|` outside brackets, strings and
 * comments. Such a type needs parentheses inside an intersection.
 */
function hasTopLevelUnion(type: string): boolean {
  let depth = 0;
  for (let i = 0; i < type.length; i++) {
    const ch = type[i];
    if (ch === '"') {
      for (i++; i < type.length && type[i] !== '"'; i++) {
        if (type[i] === "\\") i++;
      }
    } else if (ch === "/" && type[i + 1] === "*") {
      const end = type.indexOf("*/", i + 2);
      if (end === -1) return false;
      i = end + 1;
    } else if (ch === "{" || ch === "[" || ch === "(" || ch === "<") {
      depth++;
    } else if (ch === "}" || ch === "]" || ch === ")" || ch === ">") {
      depth--;
    } else if (ch === "|" && depth === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Convert the array keywords of a schema. Does not apply `nullable`.
 */
function arrayTypeString(
  schema: JSONSchema7,
  indent: string,
  ctx: ConversionContext
): string {
  // Tuple support: prefixItems (JSON Schema 2020-12)
  const prefixItems = (schema as Record<string, unknown>)
    .prefixItems as JSONSchema7Definition[];
  if (Array.isArray(prefixItems)) {
    const types = prefixItems.map((s) =>
      jsonSchemaToTypeString(s, indent, ctx)
    );
    return `[${types.join(", ")}]`;
  }

  // Tuple support: items as array (draft-07)
  if (Array.isArray(schema.items)) {
    const types = schema.items.map((s) =>
      jsonSchemaToTypeString(s, indent, ctx)
    );
    return `[${types.join(", ")}]`;
  }

  if (schema.items) {
    // Array<T>, not T[]: `[]` binds tighter than `|` and `&`, so a union or
    // intersection item type would otherwise leak out of the array.
    return `Array<${jsonSchemaToTypeString(schema.items, indent, ctx)}>`;
  }
  return "unknown[]";
}

/**
 * Convert the object keywords of a schema. Does not apply `nullable`.
 */
function objectTypeString(
  schema: JSONSchema7,
  indent: string,
  nextCtx: ConversionContext
): string {
  const props = schema.properties || {};
  const required = new Set(schema.required || []);
  const lines: string[] = [];

  for (const [propName, propSchema] of Object.entries(props)) {
    if (typeof propSchema === "boolean") {
      const boolType = propSchema ? "unknown" : "never";
      const optionalMark = required.has(propName) ? "" : "?";
      lines.push(
        `${indent}    ${quoteProp(propName)}${optionalMark}: ${boolType};`
      );
      continue;
    }

    const isRequired = required.has(propName);
    const propType = jsonSchemaToTypeString(
      propSchema,
      indent + "    ",
      nextCtx
    );
    const desc = propSchema.description;
    const format = propSchema.format;

    if (desc || format) {
      const descText = desc
        ? escapeJsDoc(desc.replace(/\r?\n/g, " "))
        : undefined;
      const formatTag = format ? `@format ${escapeJsDoc(format)}` : undefined;

      if (descText && formatTag) {
        lines.push(`${indent}    /**`);
        lines.push(`${indent}     * ${descText}`);
        lines.push(`${indent}     * ${formatTag}`);
        lines.push(`${indent}     */`);
      } else {
        lines.push(`${indent}    /** ${descText ?? formatTag} */`);
      }
    }

    const quotedName = quoteProp(propName);
    const optionalMark = isRequired ? "" : "?";
    lines.push(`${indent}    ${quotedName}${optionalMark}: ${propType};`);
  }

  // Handle additionalProperties
  if (schema.additionalProperties) {
    const valueType =
      schema.additionalProperties === true
        ? "unknown"
        : jsonSchemaToTypeString(
            schema.additionalProperties,
            indent + "    ",
            nextCtx
          );
    lines.push(`${indent}    [key: string]: ${valueType};`);
  }

  if (lines.length === 0) {
    if (schema.additionalProperties === false) {
      return "{}";
    }
    return "Record<string, unknown>";
  }

  return `{\n${lines.join("\n")}\n${indent}}`;
}

/**
 * Convert a schema as if its `type` were the single type `type`.
 * Does not apply `nullable`.
 */
function singleTypeString(
  type: string | undefined,
  schema: JSONSchema7,
  indent: string,
  ctx: ConversionContext
): string {
  if (type === "string") return "string";
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "boolean";
  if (type === "null") return "null";
  if (type === "array") return arrayTypeString(schema, indent, ctx);
  if (type === "object" || schema.properties) {
    return objectTypeString(schema, indent, ctx);
  }
  return "unknown";
}

/**
 * Convert a JSON Schema to a TypeScript type string.
 * This is a direct conversion without going through Zod.
 */
export function jsonSchemaToTypeString(
  schema: JSONSchema7Definition,
  indent: string,
  ctx: ConversionContext
): string {
  // Handle boolean schemas
  if (typeof schema === "boolean") {
    return schema ? "unknown" : "never";
  }

  // Depth guard
  if (ctx.depth >= ctx.maxDepth) return "unknown";

  // Circular reference guard (return existing alias when available for valid recursive TS)
  if (ctx.seen.has(schema)) {
    const existingAlias = ctx.refAliases?.byObject.get(schema);
    if (existingAlias) return existingAlias;
    return "unknown";
  }

  ctx.seen.add(schema);
  const nextCtx: ConversionContext = {
    ...ctx,
    depth: ctx.depth + 1
  };

  try {
    // Handle $ref
    if (schema.$ref) {
      const resolved = resolveRef(schema.$ref, ctx.root);
      if (resolved === null) return "unknown";
      if (typeof resolved === "boolean") {
        return applyNullable(resolved ? "unknown" : "never", schema);
      }
      const collector = ctx.refAliases;
      if (collector) {
        const existingByObj = collector.byObject.get(resolved);
        if (existingByObj) {
          return applyNullable(existingByObj, schema);
        }
        if (collector.hoistAll) {
          const sig = canonicalSchemaKey(resolved, ctx.root);
          const existingBySig = collector.bySignature.get(sig);
          if (existingBySig) {
            collector.byObject.set(resolved, existingBySig);
            return applyNullable(existingBySig, schema);
          }
          const alias = allocateRefTypeName(schema.$ref, collector);
          collector.byObject.set(resolved, alias);
          collector.bySignature.set(sig, alias);
          const aliasCtx: ConversionContext = {
            root: ctx.root,
            depth: 0,
            seen: new Set(),
            maxDepth: ctx.maxDepth,
            refAliases: collector
          };
          const body = jsonSchemaToTypeString(resolved, "", aliasCtx);
          collector.declarations.push(`type ${alias} = ${body}`);
          return applyNullable(alias, schema);
        }
        // Single-schema mode: inline non-recursive refs, hoist recursive targets.
        if (ctx.seen.has(resolved)) {
          const alias = allocateRefTypeName(schema.$ref, collector);
          collector.byObject.set(resolved, alias);
          collector.recursiveTargets.add(resolved);
          return applyNullable(alias, schema);
        }
        const resolvedBody = jsonSchemaToTypeString(resolved, indent, nextCtx);
        if (collector.recursiveTargets.has(resolved)) {
          const alias = collector.byObject.get(resolved);
          if (alias) {
            collector.declarations.push(`type ${alias} = ${resolvedBody}`);
            return applyNullable(alias, schema);
          }
        }
        return applyNullable(resolvedBody, schema);
      }
      return applyNullable(
        jsonSchemaToTypeString(resolved, indent, nextCtx),
        schema
      );
    }

    // Handle anyOf/oneOf (union types)
    if (schema.anyOf) {
      const types = schema.anyOf.map((s) =>
        jsonSchemaToTypeString(s, indent, nextCtx)
      );
      if (types.length === 0) return "never";
      return applyNullable(types.join(" | "), schema);
    }
    if (schema.oneOf) {
      const types = schema.oneOf.map((s) =>
        jsonSchemaToTypeString(s, indent, nextCtx)
      );
      if (types.length === 0) return "never";
      return applyNullable(types.join(" | "), schema);
    }

    // Handle allOf (intersection types)
    if (schema.allOf) {
      // `&` binds tighter than `|`, so a union member needs parentheses.
      const types = schema.allOf.map((s) => {
        const member = jsonSchemaToTypeString(s, indent, nextCtx);
        return hasTopLevelUnion(member) ? `(${member})` : member;
      });
      if (types.length === 0) return "unknown";
      return applyNullable(types.join(" & "), schema);
    }

    // Handle enum
    if (schema.enum) {
      if (schema.enum.length === 0) return "never";
      const result = schema.enum
        .map((v) => {
          if (v === null) return "null";
          if (typeof v === "string") return '"' + escapeStringLiteral(v) + '"';
          if (typeof v === "object") return JSON.stringify(v) ?? "unknown";
          return String(v);
        })
        .join(" | ");
      return applyNullable(result, schema);
    }

    // Handle const
    if (schema.const !== undefined) {
      const result =
        schema.const === null
          ? "null"
          : typeof schema.const === "string"
            ? '"' + escapeStringLiteral(schema.const) + '"'
            : typeof schema.const === "object"
              ? (JSON.stringify(schema.const) ?? "unknown")
              : String(schema.const);
      return applyNullable(result, schema);
    }

    // Handle type
    const type = schema.type;

    // Array of types (e.g., ["string", "null"]). Each member reads the
    // schema's own keywords, so ["array", "null"] keeps `items` and
    // ["object", "null"] keeps `properties`.
    if (Array.isArray(type)) {
      const types = new Set(
        type.map((t) => singleTypeString(t, schema, indent, nextCtx))
      );
      if (types.size === 0 || types.has("unknown")) return "unknown";
      return applyNullable([...types].join(" | "), schema);
    }

    if (type === "null") return "null";
    return applyNullable(
      singleTypeString(type, schema, indent, nextCtx),
      schema
    );
  } finally {
    ctx.seen.delete(schema);
  }
}

/**
 * Convert a JSON Schema to a TypeScript type declaration.
 */
export function jsonSchemaToType(
  schema: JSONSchema7,
  typeName: string
): string {
  const collector = createRefAliasCollector(false, [typeName]);
  collector.byObject.set(schema, typeName);
  const ctx: ConversionContext = {
    root: schema,
    depth: 0,
    seen: new Set(),
    maxDepth: 20,
    refAliases: collector
  };
  const typeBody = jsonSchemaToTypeString(schema, "", ctx);
  const decl = `type ${typeName} = ${typeBody}`;
  if (collector.declarations.length === 0) return decl;
  return [...collector.declarations, decl].join("\n");
}

/**
 * A tool descriptor using plain JSON Schema (no Zod or AI SDK dependency).
 */
export interface JsonSchemaToolDescriptor {
  description?: string;
  inputSchema: JSONSchema7;
  outputSchema?: JSONSchema7;
}

export type JsonSchemaToolDescriptors = Record<
  string,
  JsonSchemaToolDescriptor
>;

/**
 * Generate TypeScript type definitions from tool descriptors with JSON Schema.
 * This function has NO dependency on the AI SDK or Zod — it works purely with
 * JSON Schema objects.
 *
 * Use this when you have raw JSON Schema (e.g. from OpenAPI specs, MCP tool
 * definitions, etc.) and don't need the AI SDK.
 */
export function generateTypesFromJsonSchema(
  tools: JsonSchemaToolDescriptors
): string {
  let availableTools = "";
  let availableTypes = "";

  const toolEntries = Object.entries(tools);
  const reservedToolTypes: string[] = [];
  for (const [toolName] of toolEntries) {
    const typeName = toPascalCase(sanitizeToolName(toolName));
    reservedToolTypes.push(`${typeName}Input`, `${typeName}Output`);
  }
  const refAliases = createRefAliasCollector(true, reservedToolTypes);

  for (const [toolName, tool] of toolEntries) {
    const safeName = sanitizeToolName(toolName);
    const typeName = toPascalCase(safeName);

    try {
      const inputTypeName = `${typeName}Input`;
      const outputTypeName = `${typeName}Output`;

      refAliases.byObject.set(tool.inputSchema, inputTypeName);
      const inputBody = jsonSchemaToTypeString(tool.inputSchema, "", {
        root: tool.inputSchema,
        depth: 0,
        seen: new Set(),
        maxDepth: 20,
        refAliases
      });
      const inputType = `type ${inputTypeName} = ${inputBody}`;

      let outputType = `type ${outputTypeName} = unknown`;
      if (tool.outputSchema) {
        refAliases.byObject.set(tool.outputSchema, outputTypeName);
        const outputBody = jsonSchemaToTypeString(tool.outputSchema, "", {
          root: tool.outputSchema,
          depth: 0,
          seen: new Set(),
          maxDepth: 20,
          refAliases
        });
        outputType = `type ${outputTypeName} = ${outputBody}`;
      }

      availableTypes += `\n${inputType.trim()}`;
      availableTypes += `\n${outputType.trim()}`;

      const jsdocText = tool.description?.trim()
        ? escapeJsDoc(tool.description.trim().replace(/\r?\n/g, " "))
        : escapeJsDoc(toolName);
      availableTools += `\n\t/**\n\t * ${jsdocText}\n\t */`;
      availableTools += `\n\t${safeName}: (input: ${inputTypeName}) => Promise<${outputTypeName}>;`;
      availableTools += "\n";
    } catch {
      availableTypes += `\ntype ${typeName}Input = unknown`;
      availableTypes += `\ntype ${typeName}Output = unknown`;

      availableTools += `\n\t/**\n\t * ${escapeJsDoc(toolName)}\n\t */`;
      availableTools += `\n\t${safeName}: (input: ${typeName}Input) => Promise<${typeName}Output>;`;
      availableTools += "\n";
    }
  }

  const sharedRefTypes =
    refAliases.declarations.length > 0
      ? refAliases.declarations.join("\n")
      : "";
  availableTools = `\ndeclare const codemode: {${availableTools}}`;

  return `
${sharedRefTypes}${availableTypes}
${availableTools}
  `.trim();
}
