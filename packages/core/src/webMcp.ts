// Registers a ToolSource's tools with the browser's WebMCP model context (`document.modelContext`, falling back to
// `navigator.modelContext`). A browser that has neither does nothing and reads no tool catalog.

import { inlineData } from './chatContent.ts';
import { eitherSignal } from './eitherSignal.ts';
import { isToolError } from './toolError.ts';
import type { JsonSchema, ToolDefinition, ToolResultPart, ToolSource } from './types.ts';

// A text block in a WebMCP tool result.
export interface WebMcpTextContent {
  type: 'text';
  text: string;
}

// A base64 image block in a WebMCP tool result.
export interface WebMcpImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

export type WebMcpContent = WebMcpTextContent | WebMcpImageContent;

// The result shape WebMCP expects from a tool's `execute` callback (aligned with MCP CallToolResult).
export interface WebMcpToolResult {
  content: WebMcpContent[];
  isError?: boolean;
}

// Annotations WebMCP accepts on a registered tool.
export interface WebMcpAnnotations {
  readOnlyHint?: boolean;
}

// Context passed by the browser to a tool's `execute` callback.
export interface WebMcpClient {
  signal?: AbortSignal;
}

// A tool definition registered with a WebMCP model context.
export interface WebMcpTool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations?: WebMcpAnnotations;
  execute(input: Record<string, unknown>, client?: WebMcpClient): Promise<WebMcpToolResult>;
}

// The subset of the WebMCP model context API used to register and unregister tools via AbortSignal.
export interface WebMcpModelContext {
  registerTool(tool: WebMcpTool, options?: { signal?: AbortSignal }): void | Promise<void>;
}

export interface RegisterWebMcpToolsOptions {
  modelContext?: WebMcpModelContext;
  signal?: AbortSignal;
}

function isModelContext(value: unknown): value is WebMcpModelContext {
  return (
    typeof value === 'object'
    && value !== null
    && typeof (value as { registerTool?: unknown }).registerTool === 'function'
  );
}

// Returns `document.modelContext`, then the older `navigator.modelContext`, or null if neither is present.
export function browserModelContext(): WebMcpModelContext | null {
  if (typeof document !== 'undefined') {
    const candidate = (document as { modelContext?: unknown }).modelContext;
    if (isModelContext(candidate)) {
      return candidate;
    }
  }
  if (typeof navigator !== 'undefined') {
    const candidate = (navigator as { modelContext?: unknown }).modelContext;
    if (isModelContext(candidate)) {
      return candidate;
    }
  }
  return null;
}

function toWebMcpContent(part: ToolResultPart): WebMcpContent {
  if (part.type === 'text') {
    return { type: 'text', text: part.text };
  }
  const inline = inlineData(part.url);
  if (inline) {
    return { type: 'image', data: inline.data, mimeType: inline.mediaType };
  }
  return { type: 'text', text: part.url };
}

function toWebMcpResult(result: string | ToolResultPart[]): WebMcpToolResult {
  if (typeof result === 'string') {
    const content: WebMcpContent[] = [{ type: 'text', text: result }];
    return isToolError(result) ? { content, isError: true } : { content };
  }
  const content = result.map(toWebMcpContent);
  const failed = result.some((part) => part.type === 'text' && isToolError(part.text));
  return failed ? { content, isError: true } : { content };
}

function toWebMcpTool(tool: ToolDefinition, source: ToolSource): WebMcpTool {
  const webMcpTool: WebMcpTool = {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    async execute(input, client) {
      const options = client?.signal ? { signal: client.signal } : undefined;
      const result = await source.callTool(tool.name, input, options);
      return toWebMcpResult(result);
    },
  };
  if (tool.annotations?.readOnlyHint !== undefined) {
    webMcpTool.annotations = { readOnlyHint: tool.annotations.readOnlyHint };
  }
  return webMcpTool;
}

function noop(): void {}

// Registers every tool of `source.listTools()` with the browser's WebMCP model context and returns a function that
// unregisters every tool it registered by aborting the shared registration signal.
export async function registerWebMcpTools(
  source: ToolSource,
  options?: RegisterWebMcpToolsOptions,
): Promise<() => void> {
  const modelContext = options?.modelContext ?? browserModelContext();
  if (!modelContext || options?.signal?.aborted) {
    return noop;
  }

  const tools = await source.listTools(options?.signal ? { signal: options.signal } : undefined);
  if (options?.signal?.aborted) {
    return noop;
  }

  const controller = new AbortController();
  const registrationSignal = eitherSignal(options?.signal, controller.signal);

  for (const tool of tools) {
    try {
      await modelContext.registerTool(toWebMcpTool(tool, source), { signal: registrationSignal });
    } catch (error) {
      console.warn(`Could not register WebMCP tool "${tool.name}":`, error);
    }
  }

  return () => {
    controller.abort();
  };
}
