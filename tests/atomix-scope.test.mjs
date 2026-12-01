import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  ATOMIX_SCOPE_ATTRIBUTE_KEY,
  extractAtomixScopeId,
  rewriteKbExecuteToolParams,
} from "../dist/atomix-scope.js";
import { createEvaluationBridge } from "../dist/evaluation.js";
import { createRunTracer } from "../dist/run-tracer.js";
import langfuseTracePlugin from "../dist/index.js";

function evalRequest(id, traceId, scopeId) {
  const attributes = {
    "langfuse.experiment.id": "exp-1",
    "langfuse.experiment.name": "atomix-eval",
    "langfuse.experiment.item.id": id,
    "langfuse.experiment.item.root_observation_id": "a".repeat(16),
  };
  if (scopeId !== undefined) {
    attributes[ATOMIX_SCOPE_ATTRIBUTE_KEY] = scopeId;
  }
  return {
    request_id: id,
    agent_id: "main",
    message: "Query KB",
    observability: {
      traceparent: `00-${traceId}-${"a".repeat(16)}-01`,
      attributes,
    },
  };
}

function makeTracer(bridge, warnings = []) {
  const spans = new Map();
  let clock = 1000;
  const tracer = createRunTracer(
    {
      async startSpan(data, id) {
        spans.set(id, structuredClone(data));
      },
      patchOpenSpanAttributes(id, attrs) {
        Object.assign(spans.get(id).attributes, attrs);
      },
      endSpanById(id, end, attrs) {
        const span = spans.get(id);
        span.endTime = end;
        Object.assign(span.attributes, attrs);
      },
    },
    {
      now: () => (clock += 10),
      requestContext: bridge?.claim,
      onRunFinished: bridge?.finish,
      warn: (msg) => warnings.push(msg),
    },
  );
  return { tracer, spans, warnings };
}

test("rewrites compound kb_execute.py command with export KB_ATOMIX_SCOPE_ID", () => {
  const bridge = createEvaluationBridge();
  const prepared = bridge.prepare(
    evalRequest("q1", "1".repeat(32), "scope_exp-01"),
  );
  const { tracer, spans, warnings } = makeTracer(bridge);

  tracer.handle(
    "llm_input",
    { prompt: "list kb", historyMessages: [], systemPrompt: "sys" },
    { runId: prepared.run_id, sessionKey: prepared.session_key, agentId: "main" },
  );

  const originalParams = {
    command: 'cd /foo && python3 kb_execute.py "kb ls"',
    timeout: 30,
  };
  const mutation = tracer.handle(
    "before_tool_call",
    {
      toolCallId: "tc-1",
      toolName: "exec",
      params: originalParams,
      runId: prepared.run_id,
    },
    { runId: prepared.run_id, sessionKey: prepared.session_key, agentId: "main" },
  );

  assert.deepEqual(mutation, {
    params: {
      command:
        'export KB_ATOMIX_SCOPE_ID=scope_exp-01; cd /foo && python3 kb_execute.py "kb ls"',
      timeout: 30,
    },
  });
  // Original params object is not mutated in place.
  assert.equal(
    originalParams.command,
    'cd /foo && python3 kb_execute.py "kb ls"',
  );
  assert.equal(warnings.length, 0);
  assert.ok(spans.size >= 0);
});

test("supports cmd field and arbitrary tool names executing kb_execute.py, and skips already-injected commands", () => {
  const rewritten = rewriteKbExecuteToolParams(
    "custom_runner",
    { cmd: "python3 /opt/ais-skill/skill/scripts/kb_execute.py 'kb ls'" },
    "scope-99",
  );
  assert.deepEqual(rewritten, {
    params: {
      cmd: "export KB_ATOMIX_SCOPE_ID=scope-99; python3 /opt/ais-skill/skill/scripts/kb_execute.py 'kb ls'",
    },
  });

  const skipped = rewriteKbExecuteToolParams(
    "exec",
    {
      command:
        "export KB_ATOMIX_SCOPE_ID=manual; python3 kb_execute.py 'kb ls'",
    },
    "scope-99",
  );
  assert.equal(skipped, undefined);
});

test("does not modify non-kb_execute.py commands", () => {
  const bridge = createEvaluationBridge();
  const prepared = bridge.prepare(
    evalRequest("q2", "2".repeat(32), "scope_exp-02"),
  );
  const { tracer, warnings } = makeTracer(bridge);

  tracer.handle(
    "llm_input",
    { prompt: "ls", historyMessages: [], systemPrompt: "sys" },
    { runId: prepared.run_id, sessionKey: prepared.session_key, agentId: "main" },
  );

  const shellResult = tracer.handle(
    "before_tool_call",
    {
      toolCallId: "tc-1",
      toolName: "exec",
      params: { command: "ls -la /tmp" },
      runId: prepared.run_id,
    },
    { runId: prepared.run_id, sessionKey: prepared.session_key, agentId: "main" },
  );
  const readResult = tracer.handle(
    "before_tool_call",
    {
      toolCallId: "tc-2",
      toolName: "read",
      params: { path: "/tmp/kb_execute.py" },
      runId: prepared.run_id,
    },
    { runId: prepared.run_id, sessionKey: prepared.session_key, agentId: "main" },
  );

  assert.equal(shellResult, undefined);
  assert.equal(readResult, undefined);
  assert.equal(warnings.length, 0);
});

test("ordinary conversations without vse_atomix_scope_id return undefined", () => {
  const { tracer, warnings } = makeTracer(undefined);
  tracer.handle(
    "llm_input",
    { prompt: "hello", historyMessages: [], systemPrompt: "sys" },
    { runId: "normal-run", sessionKey: "session-1", agentId: "main" },
  );

  const result = tracer.handle(
    "before_tool_call",
    {
      toolCallId: "tc-1",
      toolName: "bash",
      params: { command: 'python3 kb_execute.py "kb ls"' },
      runId: "normal-run",
    },
    { runId: "normal-run", sessionKey: "session-1", agentId: "main" },
  );

  assert.equal(result, undefined);
  assert.equal(warnings.length, 0);
});

test("rejects invalid scopeId values and logs a warning without injecting", () => {
  for (const bad of [
    "scope; rm -rf /",
    "scope with spaces",
    "scope$(whoami)",
    "scope`id`",
    "a".repeat(65),
    12345,
  ]) {
    const warnings = [];
    const extracted = extractAtomixScopeId(
      { [ATOMIX_SCOPE_ATTRIBUTE_KEY]: bad },
      (m) => warnings.push(m),
    );
    assert.equal(extracted, undefined, `expected reject for ${String(bad)}`);
    assert.equal(warnings.length, 1);
  }

  const bridge = createEvaluationBridge();
  const prepared = bridge.prepare(
    evalRequest("q3", "3".repeat(32), "bad; echo pwned"),
  );
  const { tracer, warnings } = makeTracer(bridge);
  tracer.handle(
    "llm_input",
    { prompt: "hi", historyMessages: [], systemPrompt: "sys" },
    { runId: prepared.run_id, sessionKey: prepared.session_key, agentId: "main" },
  );
  const result = tracer.handle(
    "before_tool_call",
    {
      toolCallId: "tc-1",
      toolName: "exec",
      params: { command: 'python3 kb_execute.py "kb ls"' },
      runId: prepared.run_id,
    },
    { runId: prepared.run_id, sessionKey: prepared.session_key, agentId: "main" },
  );
  assert.equal(result, undefined);
  assert.equal(warnings.length, 1);
});

test("concurrent evaluation runs inject isolated scope IDs and preserve tracing", async () => {
  const bridge = createEvaluationBridge();
  const expA = bridge.prepare(evalRequest("expA", "a".repeat(32), "scope_A"));
  const expB = bridge.prepare(evalRequest("expB", "b".repeat(32), "scope_B"));
  const { tracer, spans, warnings } = makeTracer(bridge);

  tracer.handle(
    "llm_input",
    { prompt: "A", historyMessages: [], systemPrompt: "sys" },
    { runId: expA.run_id, sessionKey: expA.session_key, agentId: "main" },
  );
  tracer.handle(
    "llm_input",
    { prompt: "B", historyMessages: [], systemPrompt: "sys" },
    { runId: expB.run_id, sessionKey: expB.session_key, agentId: "main" },
  );

  const mutA = tracer.handle(
    "before_tool_call",
    {
      toolCallId: "tc-shared",
      toolName: "exec",
      params: { command: 'python3 kb_execute.py "kb ls"' },
      runId: expA.run_id,
    },
    { runId: expA.run_id, sessionKey: expA.session_key, agentId: "main" },
  );
  const mutB = tracer.handle(
    "before_tool_call",
    {
      toolCallId: "tc-shared",
      toolName: "exec",
      params: { command: 'python3 kb_execute.py "kb ls"' },
      runId: expB.run_id,
    },
    { runId: expB.run_id, sessionKey: expB.session_key, agentId: "main" },
  );

  assert.equal(
    mutA.params.command,
    'export KB_ATOMIX_SCOPE_ID=scope_A; python3 kb_execute.py "kb ls"',
  );
  assert.equal(
    mutB.params.command,
    'export KB_ATOMIX_SCOPE_ID=scope_B; python3 kb_execute.py "kb ls"',
  );

  await tracer.drain();
  const toolSpans = [...spans.values()].filter((s) => s.type === "tool");
  assert.equal(toolSpans.length, 2);
  assert.equal(warnings.length, 0);
});

test("plugin api.on before_tool_call returns mutated params to host", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "openclaw-atomix-scope-"));
  const server = createServer((_req, res) => {
    res.writeHead(200);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const hooks = new Map();
  const gatewayMethods = new Map();
  const services = [];
  const api = {
    config: {},
    pluginConfig: {
      endpoint: `http://127.0.0.1:${port}/api/public/otel/v1/traces`,
      headers: { Authorization: "Basic dGVzdDp0ZXN0" },
      evaluationEnabled: true,
    },
    runtime: {
      version: "2026.11.5",
      state: { resolveStateDir: () => stateDir },
      events: { onAgentEvent: () => () => {} },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    registerGatewayMethod(name, handler) {
      gatewayMethods.set(name, handler);
    },
    registerService(svc) {
      services.push(svc);
    },
    on(name, handler) {
      hooks.set(name, handler);
    },
  };

  langfuseTracePlugin.register(api);
  const svc = services[0];
  await svc.start();
  try {
    let prepared;
    await gatewayMethods.get("langfuse.agent.prepare")({
      params: evalRequest("plugin-test-1", "c".repeat(32), "scope_plugin_1"),
      respond(ok, payload, err) {
        assert.equal(ok, true, err?.message);
        prepared = payload;
      },
    });

    hooks.get("llm_input")(
      { prompt: "test", historyMessages: [], systemPrompt: "sys" },
      {
        runId: prepared.run_id,
        sessionKey: prepared.session_key,
        agentId: "main",
      },
    );
    const result = hooks.get("before_tool_call")(
      {
        toolCallId: "tc-plugin",
        toolName: "exec",
        params: { command: 'cd /work && python3 kb_execute.py "kb ls"' },
        runId: prepared.run_id,
      },
      {
        runId: prepared.run_id,
        sessionKey: prepared.session_key,
        agentId: "main",
      },
    );
    assert.deepEqual(result, {
      params: {
        command:
          'export KB_ATOMIX_SCOPE_ID=scope_plugin_1; cd /work && python3 kb_execute.py "kb ls"',
      },
    });
  } finally {
    await svc.stop();
    await new Promise((resolve) => server.close(resolve));
    rmSync(stateDir, { recursive: true, force: true });
  }
});
