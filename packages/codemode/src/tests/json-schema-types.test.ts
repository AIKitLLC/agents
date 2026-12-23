/**
 * Tests for the AI-free JSON Schema → TypeScript conversion.
 * These functions have zero dependency on ai/zod and work with plain
 * JSON Schema objects — the kind you get from MCP tool definitions
 * or OpenAPI specs.
 *
 * Each test uses toBe with the exact expected output so these tests
 * double as documentation for the output format.
 */
import { describe, it, expect } from "vitest";
import type { JSONSchema7Definition } from "json-schema";
import {
  generateTypesFromJsonSchema,
  jsonSchemaToType
} from "../json-schema-types";

// ---------------------------------------------------------------------------
// jsonSchemaToType — single schema → type declaration
// ---------------------------------------------------------------------------

describe("jsonSchemaToType", () => {
  it("converts a simple object with required and optional fields", () => {
    const result = jsonSchemaToType(
      {
        type: "object",
        properties: {
          name: { type: "string" },
          age: { type: "number" }
        },
        required: ["name"]
      },
      "UserInput"
    );

    expect(result).toBe(
      [
        "type UserInput = {",
        "    name: string;",
        "    age?: number;",
        "}"
      ].join("\n")
    );
  });

  it("converts string enums", () => {
    const result = jsonSchemaToType(
      {
        type: "object",
        properties: {
          status: { type: "string", enum: ["active", "inactive", "pending"] }
        }
      },
      "StatusInput"
    );

    expect(result).toBe(
      [
        "type StatusInput = {",
        '    status?: "active" | "inactive" | "pending";',
        "}"
      ].join("\n")
    );
  });

  it("converts nested objects", () => {
    const result = jsonSchemaToType(
      {
        type: "object",
        properties: {
          address: {
            type: "object",
            properties: {
              street: { type: "string" },
              zip: { type: "string" }
            },
            required: ["street"]
          }
        }
      },
      "PersonInput"
    );

    expect(result).toBe(
      [
        "type PersonInput = {",
        "    address?: {",
        "        street: string;",
        "        zip?: string;",
        "    };",
        "}"
      ].join("\n")
    );
  });

  it("converts arrays with typed items", () => {
    const result = jsonSchemaToType(
      {
        type: "object",
        properties: {
          tags: { type: "array", items: { type: "string" } },
          scores: { type: "array", items: { type: "number" } }
        }
      },
      "DataInput"
    );

    expect(result).toBe(
      [
        "type DataInput = {",
        "    tags?: Array<string>;",
        "    scores?: Array<number>;",
        "}"
      ].join("\n")
    );
  });

  it.each<{
    name: string;
    items: JSONSchema7Definition;
    expected: string;
  }>([
    {
      name: "type arrays",
      items: { type: ["string", "null"] },
      expected: "string | null"
    },
    {
      name: "anyOf unions",
      items: { anyOf: [{ type: "string" }, { type: "null" }] },
      expected: "string | null"
    },
    {
      name: "oneOf unions",
      items: { oneOf: [{ type: "string" }, { type: "number" }] },
      expected: "string | number"
    },
    {
      name: "enums",
      items: { enum: ["active", "inactive"] },
      expected: '"active" | "inactive"'
    },
    {
      name: "allOf intersections",
      items: {
        allOf: [
          {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"]
          },
          {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"]
          }
        ]
      },
      expected: "{\n    id: string;\n} & {\n    name: string;\n}"
    }
  ])("preserves array item grouping for $name", ({ items, expected }) => {
    expect(jsonSchemaToType({ type: "array", items }, "Items")).toBe(
      `type Items = Array<${expected}>`
    );
  });

  it("preserves nullable items resolved through a reference", () => {
    const result = jsonSchemaToType(
      {
        type: "array",
        items: { $ref: "#/definitions/Item" },
        definitions: { Item: { type: ["string", "null"] } }
      },
      "Items"
    );

    expect(result).toBe("type Items = Array<string | null>");
  });

  it("preserves OpenAPI nullable items in a nullable array", () => {
    const schema = {
      type: "array" as const,
      nullable: true,
      items: { type: "string" as const, nullable: true }
    };

    expect(jsonSchemaToType(schema, "Items")).toBe(
      "type Items = Array<string | null> | null"
    );
  });

  it("preserves union items in nested arrays", () => {
    const result = jsonSchemaToType(
      {
        type: "array",
        items: {
          type: "array",
          items: { anyOf: [{ type: "string" }, { type: "null" }] }
        }
      },
      "Rows"
    );

    expect(result).toBe("type Rows = Array<Array<string | null>>");
  });

  it("keeps item types when type is an array of types", () => {
    expect(
      jsonSchemaToType(
        { type: ["array", "null"], items: { type: "string" } },
        "Tags"
      )
    ).toBe("type Tags = Array<string> | null");
    expect(
      jsonSchemaToType(
        { type: ["string", "array"], items: { type: ["number", "null"] } },
        "Value"
      )
    ).toBe("type Value = string | Array<number | null>");
  });

  it("keeps properties when type is an array of types", () => {
    const result = jsonSchemaToType(
      {
        type: ["object", "null"],
        properties: { id: { type: "string" } },
        required: ["id"]
      },
      "User"
    );

    expect(result).toBe(
      ["type User = {", "    id: string;", "} | null"].join("\n")
    );
  });

  it("converts a type array with one entry, duplicates or no entries", () => {
    expect(jsonSchemaToType({ type: ["string"] }, "A")).toBe("type A = string");
    expect(jsonSchemaToType({ type: ["number", "integer"] }, "B")).toBe(
      "type B = number"
    );
    expect(jsonSchemaToType({ type: [] }, "C")).toBe("type C = unknown");
  });

  it("parenthesises union members of an intersection", () => {
    const result = jsonSchemaToType(
      {
        allOf: [
          { anyOf: [{ type: "string" }, { type: "number" }] },
          { enum: ["a", "b"] },
          { type: ["boolean", "null"] },
          { const: "x|y" },
          { type: "array", items: { enum: ["a", "b"] } }
        ]
      },
      "Mixed"
    );

    expect(result).toBe(
      'type Mixed = (string | number) & ("a" | "b") & (boolean | null) & "x|y" & Array<"a" | "b">'
    );
  });

  it("does not mistake a | in an object member for a union", () => {
    const result = jsonSchemaToType(
      {
        allOf: [
          {
            type: "object",
            properties: {
              kind: { enum: ["a", "b"], description: 'Either "a" | "b"' }
            }
          },
          { type: "object", properties: { id: { type: "string" } } }
        ]
      },
      "Both"
    );

    expect(result).toBe(
      [
        "type Both = {",
        '    /** Either "a" | "b" */',
        '    kind?: "a" | "b";',
        "} & {",
        "    id?: string;",
        "}"
      ].join("\n")
    );
  });

  it("converts empty anyOf, oneOf and allOf", () => {
    expect(jsonSchemaToType({ anyOf: [] }, "A")).toBe("type A = never");
    expect(jsonSchemaToType({ oneOf: [] }, "B")).toBe("type B = never");
    expect(jsonSchemaToType({ allOf: [] }, "C")).toBe("type C = unknown");
  });

  it("converts a bare string schema", () => {
    expect(jsonSchemaToType({ type: "string" }, "NameInput")).toBe(
      "type NameInput = string"
    );
  });

  it("converts an empty object schema to Record<string, unknown>", () => {
    expect(jsonSchemaToType({ type: "object" }, "EmptyInput")).toBe(
      "type EmptyInput = Record<string, unknown>"
    );
  });
});

// ---------------------------------------------------------------------------
// generateTypesFromJsonSchema — MCP-style tool descriptors
// ---------------------------------------------------------------------------

describe("generateTypesFromJsonSchema", () => {
  it("generates types for a single tool with descriptions", () => {
    const result = generateTypesFromJsonSchema({
      getWeather: {
        description: "Get weather for a city",
        inputSchema: {
          type: "object",
          properties: {
            city: { type: "string", description: "City name" },
            units: {
              type: "string",
              enum: ["celsius", "fahrenheit"]
            }
          },
          required: ["city"]
        }
      }
    });

    expect(result).toBe(
      [
        "type GetWeatherInput = {",
        "    /** City name */",
        "    city: string;",
        '    units?: "celsius" | "fahrenheit";',
        "}",
        "type GetWeatherOutput = unknown",
        "",
        "declare const codemode: {",
        "\t/**",
        "\t * Get weather for a city",
        "\t */",
        "\tgetWeather: (input: GetWeatherInput) => Promise<GetWeatherOutput>;",
        "}"
      ].join("\n")
    );
  });

  it("generates types for multiple tools with name sanitization", () => {
    const result = generateTypesFromJsonSchema({
      search: {
        description: "Search for items",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "number" }
          },
          required: ["query"]
        }
      },
      "get-item": {
        description: "Get an item by ID",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string" }
          },
          required: ["id"]
        }
      }
    });

    expect(result).toBe(
      [
        "type SearchInput = {",
        "    query: string;",
        "    limit?: number;",
        "}",
        "type SearchOutput = unknown",
        "type GetItemInput = {",
        "    id: string;",
        "}",
        "type GetItemOutput = unknown",
        "",
        "declare const codemode: {",
        "\t/**",
        "\t * Search for items",
        "\t */",
        "\tsearch: (input: SearchInput) => Promise<SearchOutput>;",
        "",
        "\t/**",
        "\t * Get an item by ID",
        "\t */",
        "\tget_item: (input: GetItemInput) => Promise<GetItemOutput>;",
        "}"
      ].join("\n")
    );
  });

  it("generates typed output schemas when provided", () => {
    const result = generateTypesFromJsonSchema({
      getUser: {
        description: "Get a user",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"]
        },
        outputSchema: {
          type: "object",
          properties: {
            name: { type: "string" },
            email: { type: "string" }
          },
          required: ["name", "email"]
        }
      }
    });

    expect(result).toBe(
      [
        "type GetUserInput = {",
        "    id: string;",
        "}",
        "type GetUserOutput = {",
        "    name: string;",
        "    email: string;",
        "}",
        "",
        "declare const codemode: {",
        "\t/**",
        "\t * Get a user",
        "\t */",
        "\tgetUser: (input: GetUserInput) => Promise<GetUserOutput>;",
        "}"
      ].join("\n")
    );
  });

  it("preserves nullable array items in tool inputs and outputs", () => {
    const schema = {
      type: "array" as const,
      items: { anyOf: [{ type: "string" as const }, { type: "null" as const }] }
    };
    const result = generateTypesFromJsonSchema({
      echo: { inputSchema: schema, outputSchema: schema }
    });

    expect(result).toContain("type EchoInput = Array<string | null>");
    expect(result).toContain("type EchoOutput = Array<string | null>");
  });

  it("handles an empty tool set", () => {
    expect(generateTypesFromJsonSchema({})).toBe("declare const codemode: {}");
  });

  it("generates types from MCP-style tool definitions", () => {
    const result = generateTypesFromJsonSchema({
      create_issue: {
        description: "Create a GitHub issue",
        inputSchema: {
          type: "object" as const,
          properties: {
            owner: {
              type: "string" as const,
              description: "Repository owner"
            },
            repo: {
              type: "string" as const,
              description: "Repository name"
            },
            title: {
              type: "string" as const,
              description: "Issue title"
            },
            body: {
              type: "string" as const,
              description: "Issue body"
            },
            labels: {
              type: "array" as const,
              items: { type: "string" as const },
              description: "Labels to add"
            }
          },
          required: ["owner", "repo", "title"] as string[]
        }
      },
      list_issues: {
        description: "List issues in a repository",
        inputSchema: {
          type: "object" as const,
          properties: {
            owner: { type: "string" as const },
            repo: { type: "string" as const },
            state: {
              type: "string" as const,
              enum: ["open", "closed", "all"]
            },
            per_page: { type: "number" as const }
          },
          required: ["owner", "repo"] as string[]
        }
      }
    });

    expect(result).toBe(
      [
        "type CreateIssueInput = {",
        "    /** Repository owner */",
        "    owner: string;",
        "    /** Repository name */",
        "    repo: string;",
        "    /** Issue title */",
        "    title: string;",
        "    /** Issue body */",
        "    body?: string;",
        "    /** Labels to add */",
        "    labels?: Array<string>;",
        "}",
        "type CreateIssueOutput = unknown",
        "type ListIssuesInput = {",
        "    owner: string;",
        "    repo: string;",
        '    state?: "open" | "closed" | "all";',
        "    per_page?: number;",
        "}",
        "type ListIssuesOutput = unknown",
        "",
        "declare const codemode: {",
        "\t/**",
        "\t * Create a GitHub issue",
        "\t */",
        "\tcreate_issue: (input: CreateIssueInput) => Promise<CreateIssueOutput>;",
        "",
        "\t/**",
        "\t * List issues in a repository",
        "\t */",
        "\tlist_issues: (input: ListIssuesInput) => Promise<ListIssuesOutput>;",
        "}"
      ].join("\n")
    );
  });

  it("emits shared named type aliases once for repeated and cross-tool $ref targets", () => {
    const addressDef = {
      type: "object" as const,
      description: "Postal mailing address",
      properties: {
        street: { type: "string" as const, description: "Street line" },
        city: { type: "string" as const, description: "City name" },
        postal_code: { type: "string" as const, description: "Postal code" },
        country: { type: "string" as const, description: "ISO country code" }
      },
      required: ["street", "city", "country"]
    };

    const result = generateTypesFromJsonSchema({
      create_order: {
        description: "Create an order",
        inputSchema: {
          type: "object",
          properties: {
            billing: { $ref: "#/$defs/address" },
            shipping: { $ref: "#/$defs/address", nullable: true }
          },
          required: ["billing"],
          $defs: { address: addressDef }
        } as Record<string, unknown>
      },
      update_profile: {
        description: "Update user profile",
        inputSchema: {
          type: "object",
          properties: {
            home: { $ref: "#/definitions/address" },
            work: { $ref: "#/definitions/address" }
          },
          definitions: { address: addressDef }
        }
      }
    });

    // Shared Address alias emitted exactly once across both tools and all 4 sites.
    expect(result.match(/^type Address = \{/gm)).toHaveLength(1);
    expect(result).toContain("billing: Address;");
    expect(result).toContain("shipping?: Address | null;");
    expect(result).toContain("home?: Address;");
    expect(result).toContain("work?: Address;");
    expect(result).not.toContain("@param input.");
  });

  it("preserves recursive $ref types in both generateTypesFromJsonSchema and jsonSchemaToType", () => {
    const treeSchema = {
      type: "object" as const,
      properties: {
        root: { $ref: "#/$defs/tree-node" }
      },
      required: ["root"],
      $defs: {
        "tree-node": {
          type: "object" as const,
          properties: {
            label: { type: "string" as const },
            children: {
              type: "array" as const,
              items: { $ref: "#/$defs/tree-node" }
            }
          },
          required: ["label"]
        }
      }
    };

    const generated = generateTypesFromJsonSchema({
      walk_tree: {
        description: "Walk a tree",
        inputSchema: treeSchema as Record<string, unknown>
      },
      clone_tree: {
        description: "Clone a tree",
        inputSchema: treeSchema as Record<string, unknown>
      }
    });

    expect(generated.match(/^type TreeNode = \{/gm)).toHaveLength(1);
    expect(generated).toContain("children?: Array<TreeNode>;");
    expect(generated).toContain("root: TreeNode;");
    expect(generated).not.toContain("Array<unknown>");

    const single = jsonSchemaToType(
      treeSchema as Record<string, unknown>,
      "TreeInput"
    );
    expect(single).toContain("type TreeNode = {");
    expect(single).toContain("children?: Array<TreeNode>;");
    expect(single).not.toContain("Array<unknown>");

    // Root self-reference via "#" references the declared type name directly.
    const rootSelfRef = generateTypesFromJsonSchema({
      node: {
        description: "Recursive node",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string" },
            next: { $ref: "#" }
          },
          required: ["id"]
        }
      }
    });
    expect(rootSelfRef).toContain("next?: NodeInput;");
    expect(rootSelfRef).not.toContain("next?: unknown;");
  });

  it("avoids name collisions with tool types, distinct $defs, and TS built-in names", () => {
    const result = generateTypesFromJsonSchema({
      search: {
        description: "Search",
        inputSchema: {
          type: "object",
          properties: {
            nested: { $ref: "#/$defs/SearchInput" },
            meta: { $ref: "#/$defs/Record" },
            always: { $ref: "#/$defs/Allow" },
            blocked: { $ref: "#/$defs/Deny" }
          },
          $defs: {
            SearchInput: {
              type: "object",
              properties: { q: { type: "string" } }
            },
            Record: {
              type: "object",
              properties: { k: { type: "string" } }
            },
            Allow: true,
            Deny: false
          }
        } as Record<string, unknown>
      },
      other: {
        description: "Other",
        inputSchema: {
          type: "object",
          properties: {
            alt: { $ref: "#/$defs/Record" }
          },
          $defs: {
            Record: {
              type: "object",
              properties: { v: { type: "number" } }
            }
          }
        } as Record<string, unknown>
      }
    });

    expect(result).toContain("type SearchInput2 = {");
    expect(result).toContain("nested?: SearchInput2;");
    expect(result).toContain("type Record2 = {");
    expect(result).toContain("meta?: Record2;");
    expect(result).toContain("type Record3 = {");
    expect(result).toContain("alt?: Record3;");
    // Boolean schemas resolve directly without emitting trivial aliases.
    expect(result).toContain("always?: unknown;");
    expect(result).toContain("blocked?: never;");
    expect(result).not.toContain("type Allow =");
    expect(result).not.toContain("type Deny =");
  });
});
