import { parse } from "jsonc-parser";
import { z } from "zod";
import { mkdir, writeFile } from "fs/promises";
import { dirname, join, parse as parsePath, resolve } from "path";
import { homedir } from "os";
import type { Config } from "./schema";
import { ConfigSchema } from "./schema";

/** npm package name for schema URL */
const NPM_PACKAGE = "opencode-toolbox";

/**
 * Get the JSON Schema URL
 * Uses unpkg CDN with @latest for auto-updates on npm publish
 */
export function getSchemaUrl(_version?: string): string {
  return `https://unpkg.com/${NPM_PACKAGE}@latest/toolbox.schema.json`;
}

/**
 * Generate default config content with schema reference
 * @param version - Package version for schema URL
 * @returns JSONC string with default config
 */
export function generateDefaultConfig(version: string): string {
  const schemaUrl = getSchemaUrl(version);
  return `{
  "$schema": "${schemaUrl}",
  "mcp": {
    // Add your MCP servers here
    // Example:
    // "time": {
    //   "type": "local",
    //   "command": ["npx", "-y", "@anthropic/mcp-time"]
    // }
  },
  "settings": {
    "defaultLimit": 5,
    "initMode": "eager"
  }
}
`;
}

/**
 * Create default config file if it doesn't exist
 * @param filePath - Path to config file
 * @param version - Package version for schema URL
 * @returns true if file was created, false if it already existed
 */
export async function createDefaultConfigIfMissing(
  filePath: string,
  version: string,
): Promise<boolean> {
  try {
    const file = Bun.file(filePath);
    const exists = await file.exists();
    if (exists) {
      return false;
    }

    // Create directory if needed
    const dir = dirname(filePath);
    await mkdir(dir, { recursive: true });

    // Write default config
    const content = generateDefaultConfig(version);
    await writeFile(filePath, content, "utf-8");
    return true;
  } catch {
    // Ignore errors - non-critical
    return false;
  }
}

/**
 * Interpolate environment variables in config values
 * Handles {env:VAR_NAME} pattern
 */
function interpolateEnvVars(obj: any): any {
  if (typeof obj === "string") {
    // Replace {env:VAR_NAME} with actual env var or empty string
    return obj.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, varName) => {
      return process.env[varName] || "";
    });
  }

  if (Array.isArray(obj)) {
    return obj.map(interpolateEnvVars);
  }

  if (obj && typeof obj === "object") {
    const result: any = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = interpolateEnvVars(value);
    }
    return result;
  }

  return obj;
}

/**
 * Parse and validate opencode-toolbox.jsonc config
 * @param jsonc - JSONC string (may contain comments)
 * @returns Zod validation result
 */
export function parseConfig(jsonc: string): ReturnType<typeof ConfigSchema.safeParse> {
  try {
    // Parse JSONC (handles comments and trailing commas)
    const parsed = parse(jsonc);

    // Interpolate environment variables
    const interpolated = interpolateEnvVars(parsed);

    // Validate against schema
    return ConfigSchema.safeParse(interpolated);
  } catch (error) {
    // Return Zod error for JSON parsing errors
    return {
      success: false,
      error: new z.ZodError([
        {
          code: z.ZodIssueCode.custom,
          message: `Failed to parse JSONC: ${error instanceof Error ? error.message : String(error)}`,
          path: [],
        },
      ]),
    } as any;
  }
}

function parseConfigObject(jsonc: string): { success: true; data: any } | { success: false; error: z.ZodError } {
  try {
    const parsed = parse(jsonc);
    return { success: true, data: interpolateEnvVars(parsed) };
  } catch (error) {
    return { success: false, error: zodError(`Failed to parse JSONC: ${error instanceof Error ? error.message : String(error)}`) };
  }
}

/**
 * Load config from file path
 * @param filePath - Path to config file
 * @returns Zod validation result
 */
export async function loadConfig(filePath: string): Promise<ReturnType<typeof ConfigSchema.safeParse>> {
  try {
    const file = Bun.file(filePath);
    const content = await file.text();
    return parseConfig(content);
  } catch (error) {
    return {
      success: false,
      error: new z.ZodError([
        {
          code: z.ZodIssueCode.custom,
          message: `Failed to read config file: ${error instanceof Error ? error.message : String(error)}`,
          path: [],
        },
      ]),
    } as any;
  }
}

export type LoadLayeredConfigResult =
  | { success: true; data: Config; sources: string[] }
  | { success: false; error: z.ZodError; sources: string[] };

const TOOLBOX_CONFIG_FILENAMES = [
  "toolbox.jsonc",
  "toolbox.json",
  "opencode-toolbox.jsonc",
  "opencode-toolbox.json",
];

async function fileExists(filePath: string): Promise<boolean> {
  return Bun.file(filePath).exists();
}

function unique(paths: string[]): string[] {
  return [...new Set(paths)];
}

function splitExplicitConfigPaths(value: string): string[] {
  return value
    .split(process.platform === "win32" ? ";" : ":")
    .map((item) => item.trim())
    .filter(Boolean);
}

function ancestors(startDir: string): string[] {
  const resolved = resolve(startDir);
  const root = parsePath(resolved).root;
  const result: string[] = [];
  let current = resolved;

  while (true) {
    result.push(current);
    if (current === root) break;
    current = dirname(current);
  }

  return result.reverse();
}

/**
 * Discover toolbox config layers using the same broad model as OpenCode config:
 * global config first, then directory-scoped configs from the filesystem root
 * down to the current project/agent directory. Later layers override earlier
 * layers by MCP server name and settings key.
 */
export async function discoverConfigPaths(options: {
  startDir?: string;
  homeDir?: string;
  explicitConfigPath?: string;
} = {}): Promise<string[]> {
  if (options.explicitConfigPath) {
    return unique(splitExplicitConfigPaths(options.explicitConfigPath).map((item) => resolve(item)));
  }

  const home = options.homeDir ?? homedir();
  const startDir = options.startDir ?? process.cwd();
  const candidates: string[] = [join(home, ".config", "opencode", "toolbox.jsonc")];

  for (const dir of ancestors(startDir)) {
    for (const filename of TOOLBOX_CONFIG_FILENAMES) {
      candidates.push(join(dir, filename));
      candidates.push(join(dir, ".opencode", filename));
    }
  }

  const existing: string[] = [];
  for (const candidate of unique(candidates)) {
    if (await fileExists(candidate)) existing.push(candidate);
  }

  return existing;
}

function mergeConfigObjects(base: any, override: any): any {
  return {
    $schema: override.$schema ?? base.$schema,
    mcp: {
      ...base.mcp,
      ...override.mcp,
    },
    settings: {
      ...base.settings,
      ...override.settings,
      connection: {
        ...base.settings?.connection,
        ...override.settings?.connection,
      },
    },
  };
}

function zodError(message: string): z.ZodError {
  return new z.ZodError([
    {
      code: z.ZodIssueCode.custom,
      message,
      path: [],
    },
  ]);
}

/**
 * Load and merge multiple toolbox config layers. Use discoverConfigPaths() to
 * get OpenCode-style sources, then validate each source and the final merged
 * config. Later sources override earlier sources.
 */
export async function loadLayeredConfig(paths: string[]): Promise<LoadLayeredConfigResult> {
  if (paths.length === 0) {
    return { success: false, error: zodError("No toolbox config files found"), sources: [] };
  }

  let merged: any | undefined;
  const sources: string[] = [];

  for (const path of paths) {
    let content: string;
    try {
      content = await Bun.file(path).text();
    } catch (error) {
      return {
        success: false,
        error: zodError(`Failed to read config file: ${error instanceof Error ? error.message : String(error)}`),
        sources: [...sources, path],
      };
    }

    const result = parseConfigObject(content);
    if (!result.success) {
      return { success: false, error: result.error, sources: [...sources, path] };
    }

    sources.push(path);
    merged = merged ? mergeConfigObjects(merged, result.data) : result.data;
  }

  const finalResult = ConfigSchema.safeParse(merged);
  if (!finalResult.success) {
    return { success: false, error: finalResult.error, sources };
  }

  return { success: true, data: finalResult.data, sources };
}
