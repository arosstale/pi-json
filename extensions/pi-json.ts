/**
 * pi-json — interactive JSON viewer, query, and formatter.
 * /json file.json              → pretty-print with colors
 * /json file.json '.users[0]'  → jq-style query
 * /json '{"key":"val"}'        → parse inline JSON
 * /json file.json keys         → show all keys
 * /json file.json flatten      → flatten nested objects
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const RST = "\x1b[0m";
const B = "\x1b[1m";
const D = "\x1b[2m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const MAGENTA = "\x1b[35m";
const RED = "\x1b[31m";

function colorize(json: any, indent = 0, maxDepth = 10): string {
  if (indent > maxDepth) return `${D}...${RST}`;
  const pad = "  ".repeat(indent);
  const pad1 = "  ".repeat(indent + 1);

  if (json === null) return `${D}null${RST}`;
  if (json === undefined) return `${D}undefined${RST}`;
  if (typeof json === "boolean") return `${MAGENTA}${json}${RST}`;
  if (typeof json === "number") return `${YELLOW}${json}${RST}`;
  if (typeof json === "string") {
    if (json.length > 200) return `${GREEN}"${json.slice(0, 200)}..."${RST}`;
    return `${GREEN}"${json}"${RST}`;
  }

  if (Array.isArray(json)) {
    if (json.length === 0) return "[]";
    if (json.length <= 3 && json.every(v => typeof v !== "object" || v === null)) {
      return `[${json.map(v => colorize(v, indent)).join(", ")}]`;
    }
    const items = json.slice(0, 50).map(v => `${pad1}${colorize(v, indent + 1, maxDepth)}`);
    let result = `[\n${items.join(",\n")}\n${pad}]`;
    if (json.length > 50) result = `[\n${items.join(",\n")},\n${pad1}${D}... (${json.length - 50} more)${RST}\n${pad}]`;
    return result;
  }

  if (typeof json === "object") {
    const keys = Object.keys(json);
    if (keys.length === 0) return "{}";
    const entries = keys.slice(0, 50).map(k => `${pad1}${CYAN}"${k}"${RST}: ${colorize(json[k], indent + 1, maxDepth)}`);
    let result = `{\n${entries.join(",\n")}\n${pad}}`;
    if (keys.length > 50) result = `{\n${entries.join(",\n")},\n${pad1}${D}... (${keys.length - 50} more keys)${RST}\n${pad}}`;
    return result;
  }

  return String(json);
}

function queryJson(data: any, path: string): any {
  // Simple jq-style: .key, .key.sub, .arr[0], .arr[*].name
  const parts = path.replace(/^\.*/, "").split(/\./).filter(Boolean);
  let current = data;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    const arrMatch = part.match(/^(\w+)\[(\d+|\*)\]$/);
    if (arrMatch) {
      current = current[arrMatch[1]];
      if (arrMatch[2] === "*") {
        if (!Array.isArray(current)) return undefined;
        // Continue with remaining path on each element
        const remaining = parts.slice(parts.indexOf(part) + 1).join(".");
        if (remaining) return current.map((item: any) => queryJson(item, remaining));
        return current;
      }
      current = current?.[parseInt(arrMatch[2])];
    } else if (part.match(/^\[\d+\]$/)) {
      current = current[parseInt(part.slice(1, -1))];
    } else {
      current = current[part];
    }
  }
  return current;
}

function flattenObj(obj: any, prefix = ""): Record<string, any> {
  const result: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(result, flattenObj(v, key));
    } else {
      result[key] = v;
    }
  }
  return result;
}

function getAllKeys(obj: any, prefix = ""): string[] {
  const keys: string[] = [];
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      keys.push(key);
      if (v && typeof v === "object" && !Array.isArray(v)) {
        keys.push(...getAllKeys(v, key));
      }
    }
  }
  return keys;
}

function summary(data: any): string {
  const lines: string[] = [];
  if (Array.isArray(data)) {
    lines.push(`${B}Array${RST} (${YELLOW}${data.length}${RST} items)`);
    if (data.length > 0 && typeof data[0] === "object") {
      lines.push(`${D}Item keys: ${Object.keys(data[0]).join(", ")}${RST}`);
    }
  } else if (typeof data === "object" && data !== null) {
    const keys = Object.keys(data);
    lines.push(`${B}Object${RST} (${YELLOW}${keys.length}${RST} keys)`);
    for (const k of keys.slice(0, 15)) {
      const v = data[k];
      const type = Array.isArray(v) ? `array[${v.length}]` : typeof v;
      lines.push(`  ${CYAN}${k}${RST}: ${D}${type}${RST}`);
    }
    if (keys.length > 15) lines.push(`  ${D}... ${keys.length - 15} more${RST}`);
  } else {
    lines.push(`${typeof data}: ${colorize(data)}`);
  }
  return lines.join("\n");
}

export default function piJson(pi: ExtensionAPI) {
  pi.registerCommand("json", {
    description: "JSON viewer/query. /json file.json | /json file.json '.path' | /json '{...}' | /json file keys|flatten|summary",
    handler: async (args, ctx) => {
      const raw = args.trim();
      if (!raw) { ctx.ui.notify("Usage: /json file.json ['.query'] | /json '{...}' | /json file keys|flatten|summary", "info"); return; }

      let data: any;
      let source = "";
      let query = "";
      let mode = "print"; // print, keys, flatten, summary

      // Try to parse as inline JSON first
      if (raw.startsWith("{") || raw.startsWith("[")) {
        try { data = JSON.parse(raw); source = "inline"; } catch {}
      }

      if (!data) {
        // Parse: file [query|mode]
        const parts = raw.match(/^(\S+)\s+(.+)$/) || [null, raw, ""];
        const filePath = parts[1] || raw;
        const arg2 = (parts[2] || "").trim();

        if (arg2.startsWith(".") || arg2.startsWith("[")) query = arg2;
        else if (["keys", "flatten", "flat", "summary", "info", "shape"].includes(arg2.toLowerCase())) mode = arg2.toLowerCase();

        const resolved = resolve(filePath);
        if (!existsSync(resolved)) { ctx.ui.notify(`File not found: ${filePath}`, "error"); return; }

        try {
          const text = readFileSync(resolved, "utf-8");
          data = JSON.parse(text);
          source = filePath;
        } catch (e: any) {
          ctx.ui.notify(`Invalid JSON: ${e.message}`, "error"); return;
        }
      }

      // Apply query
      if (query) {
        data = queryJson(data, query);
        if (data === undefined) { ctx.ui.notify(`No match for query: ${query}`, "warn"); return; }
      }

      // Output
      let output = "";
      switch (mode.toLowerCase()) {
        case "keys":
          const keys = getAllKeys(data);
          output = `${B}Keys (${keys.length}):${RST}\n${keys.map(k => `  ${CYAN}${k}${RST}`).join("\n")}`;
          break;
        case "flatten": case "flat":
          const flat = flattenObj(data);
          output = colorize(flat);
          break;
        case "summary": case "info": case "shape":
          output = summary(data);
          break;
        default:
          output = colorize(data);
      }

      if (source) output = `${D}${source}${query ? ` → ${query}` : ""}${RST}\n${output}`;
      ctx.ui.notify(output, "info");
    },
  });

  pi.registerTool({ name: "json_query",
    description: "Parse JSON file or string and query with jq-style paths",
    parameters: Type.Object({
      file: Type.Optional(Type.String({ description: "Path to JSON file" })),
      json: Type.Optional(Type.String({ description: "Inline JSON string" })),
      query: Type.Optional(Type.String({ description: "jq-style query path, e.g. '.users[0].name'" })),
    }),
    execute: async (params) => {
      let data: any;
      if (params.json) data = JSON.parse(params.json);
      else if (params.file) data = JSON.parse(readFileSync(resolve(params.file), "utf-8"));
      else return { error: "Provide file or json" };
      if (params.query) data = queryJson(data, params.query);
      return data;
    },
  });
}
