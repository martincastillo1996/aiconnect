// Unit tests for WebMCP tool registration using a fake modelContext.

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { toolError } from './toolError.ts';
import type { ToolDefinition, ToolResultPart, ToolSource } from './types.ts';
import {
  browserModelContext,
  registerWebMcpTools,
  type WebMcpModelContext,
  type WebMcpTool,
} from './webMcp.ts';

function createFakeModelContext(): WebMcpModelContext & { registered: Map<string, WebMcpTool> } {
  const registered = new Map<string, WebMcpTool>();
  return {
    registered,
    registerTool(tool, options) {
      if (registered.has(tool.name)) {
        throw new Error(`Tool "${tool.name}" is already registered.`);
      }
      if (options?.signal?.aborted) {
        return;
      }
      registered.set(tool.name, tool);
      options?.signal?.addEventListener('abort', () => {
        registered.delete(tool.name);
      }, { once: true });
    },
  };
}

function createFakeSource(
  tools: ToolDefinition[],
  callToolImpl: ToolSource['callTool'] = async () => 'ok',
): ToolSource & { listCalls: number } {
  const source: ToolSource & { listCalls: number } = {
    listCalls: 0,
    async listTools() {
      source.listCalls += 1;
      return tools;
    },
    callTool: callToolImpl,
  };
  return source;
}

const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function setGlobal(name: 'document' | 'navigator', value: unknown): void {
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  });
}

function restoreGlobal(name: 'document' | 'navigator', descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) {
    Object.defineProperty(globalThis, name, descriptor);
  } else {
    delete (globalThis as Record<string, unknown>)[name];
  }
}

afterEach(() => {
  restoreGlobal('document', originalDocument);
  restoreGlobal('navigator', originalNavigator);
});

test('browserModelContext prefers document.modelContext over navigator.modelContext', () => {
  const documentContext = createFakeModelContext();
  const navigatorContext = createFakeModelContext();
  setGlobal('document', { modelContext: documentContext });
  setGlobal('navigator', { modelContext: navigatorContext });

  assert.equal(browserModelContext(), documentContext);
});

test('browserModelContext falls back to navigator.modelContext', () => {
  const navigatorContext = createFakeModelContext();
  setGlobal('document', {});
  setGlobal('navigator', { modelContext: navigatorContext });

  assert.equal(browserModelContext(), navigatorContext);
});

test('browserModelContext returns null when neither object exposes modelContext', () => {
  setGlobal('document', {});
  setGlobal('navigator', {});

  assert.equal(browserModelContext(), null);
});

test('browserModelContext returns null when neither document nor navigator exists', () => {
  setGlobal('document', undefined);
  setGlobal('navigator', undefined);

  assert.equal(browserModelContext(), null);
});

test('registerWebMcpTools does nothing and skips listTools without modelContext', async () => {
  setGlobal('document', {});
  setGlobal('navigator', {});
  const source = createFakeSource([{ name: 'search', description: 'Search items', inputSchema: {} }]);

  const unregister = await registerWebMcpTools(source);
  assert.equal(source.listCalls, 0);
  assert.doesNotThrow(() => unregister());
});

test('registerWebMcpTools registers tools on document.modelContext with readOnlyHint', async () => {
  const context = createFakeModelContext();
  setGlobal('document', { modelContext: context });
  setGlobal('navigator', {});

  const tools: ToolDefinition[] = [
    {
      name: 'get_book',
      description: 'Get a book by id',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'add_to_cart',
      description: 'Add a book to the cart',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    },
  ];
  await registerWebMcpTools(createFakeSource(tools));

  assert.equal(context.registered.size, 2);
  const getBook = context.registered.get('get_book');
  assert.ok(getBook);
  assert.equal(getBook.description, 'Get a book by id');
  assert.deepEqual(getBook.inputSchema, tools[0].inputSchema);
  assert.deepEqual(getBook.annotations, { readOnlyHint: true });

  const addToCart = context.registered.get('add_to_cart');
  assert.ok(addToCart);
  assert.equal(addToCart.annotations, undefined);
});

test('registerWebMcpTools registers tools on navigator.modelContext fallback', async () => {
  const context = createFakeModelContext();
  setGlobal('document', {});
  setGlobal('navigator', { modelContext: context });

  const source = createFakeSource([{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' } }]);
  await registerWebMcpTools(source);

  assert.deepEqual([...context.registered.keys()], ['ping']);
});

test('registerWebMcpTools forwards calls, arguments, signal, and image results', async () => {
  const context = createFakeModelContext();
  const received: Array<{ name: string; args: Record<string, unknown>; signal?: AbortSignal }> = [];
  const parts: ToolResultPart[] = [
    { type: 'text', text: 'Cover image' },
    { type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' },
  ];
  const source = createFakeSource(
    [
      { name: 'echo', description: 'Echo text', inputSchema: { type: 'object' } },
      { name: 'cover', description: 'Return cover', inputSchema: { type: 'object' } },
    ],
    async (name, args, options) => {
      received.push({ name, args, signal: options?.signal });
      return name === 'cover' ? parts : `Echo: ${String(args.text)}`;
    },
  );

  await registerWebMcpTools(source, { modelContext: context });

  const callController = new AbortController();
  const echoResult = await context.registered.get('echo')?.execute(
    { text: 'hello' },
    { signal: callController.signal },
  );
  assert.deepEqual(echoResult, { content: [{ type: 'text', text: 'Echo: hello' }] });
  assert.equal(received[0].name, 'echo');
  assert.deepEqual(received[0].args, { text: 'hello' });
  assert.equal(received[0].signal, callController.signal);

  const coverResult = await context.registered.get('cover')?.execute({});
  assert.deepEqual(coverResult, {
    content: [
      { type: 'text', text: 'Cover image' },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    ],
  });
});

test('registerWebMcpTools marks toolError as isError and rejects thrown errors', async () => {
  const context = createFakeModelContext();
  const source = createFakeSource(
    [
      { name: 'soft_fail', description: 'Returns a tool error', inputSchema: { type: 'object' } },
      { name: 'hard_fail', description: 'Throws an error', inputSchema: { type: 'object' } },
    ],
    async (name) => {
      if (name === 'soft_fail') {
        return toolError('Book not found');
      }
      throw new Error('Network down');
    },
  );

  await registerWebMcpTools(source, { modelContext: context });

  const softResult = await context.registered.get('soft_fail')?.execute({});
  assert.deepEqual(softResult, {
    content: [{ type: 'text', text: 'Tool error: Book not found' }],
    isError: true,
  });

  await assert.rejects(
    () => context.registered.get('hard_fail')!.execute({}),
    /Network down/,
  );
});

test('registerWebMcpTools skips a refused tool and keeps registering the rest', async () => {
  const context = createFakeModelContext();
  context.registerTool({
    name: 'taken',
    description: 'Existing tool',
    inputSchema: { type: 'object' },
    execute: async () => ({ content: [{ type: 'text', text: 'existing' }] }),
  });

  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    await registerWebMcpTools(
      createFakeSource([
        { name: 'taken', description: 'Duplicate', inputSchema: { type: 'object' } },
        { name: 'fresh', description: 'New tool', inputSchema: { type: 'object' } },
      ]),
      { modelContext: context },
    );
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(warnings.length, 1);
  assert.deepEqual([...context.registered.keys()], ['taken', 'fresh']);
});

test('registerWebMcpTools unregisters only the tools it registered', async () => {
  const context = createFakeModelContext();
  context.registerTool({
    name: 'existing',
    description: 'Registered by another script',
    inputSchema: { type: 'object' },
    execute: async () => ({ content: [{ type: 'text', text: 'stay' }] }),
  });
  const source = createFakeSource([
    { name: 'one', description: 'First', inputSchema: { type: 'object' } },
    { name: 'two', description: 'Second', inputSchema: { type: 'object' } },
  ]);

  const unregister = await registerWebMcpTools(source, { modelContext: context });
  assert.deepEqual([...context.registered.keys()], ['existing', 'one', 'two']);

  unregister();
  assert.deepEqual([...context.registered.keys()], ['existing']);
});
