#!/usr/bin/env node
// Minimal fake ACP agent for T-16 integration tests.
// It never touches the filesystem: it only exercises the client's protocol handling
// (permission rejection, cancel-before-read, timeouts, non-zero exit).

import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
let nextSession = "fake-session";
let activePromptId = null;
let pendingPermission = null;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

function error(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function update(sessionId, value) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: value },
  });
}

function finishCancelled(sessionId) {
  if (activePromptId == null) return;
  const id = activePromptId;
  activePromptId = null;
  result(id, { stopReason: "cancelled" });
}

function promptText(params) {
  const blocks = params?.prompt ?? [];
  return blocks.map((block) => (typeof block?.text === "string" ? block.text : "")).join("");
}

const configOptions = [
  {
    id: "model",
    currentValue: "fake-default",
    options: [
      { value: "fake-default", name: "Fake Default" },
      { value: "person-glm-5-4", name: "GLM 5.4" },
    ],
  },
  {
    id: "effort",
    currentValue: "low",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ],
  },
];

rl.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }

  // Response to our request_permission (id 900).
  if (message.id === 900 && !message.method) {
    const option = message.result?.outcome?.optionId ?? message.result?.outcome;
    pendingPermission = null;
    if (activePromptId != null) {
      const sessionId = "fake-session";
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "write-1",
        title: "Write",
        kind: "edit",
        status: option === "allow_once" ? "completed" : "failed",
      });
      finishCancelled(sessionId);
    }
    return;
  }

  const method = message.method;
  if (method === "initialize") {
    result(message.id, {
      protocolVersion: 1,
      _meta: { workspace: process.cwd() },
      agentCapabilities: {},
    });
    return;
  }
  if (method === "session/new") {
    result(message.id, {
      sessionId: nextSession,
      modes: { currentModeId: "default", availableModes: [] },
      configOptions,
    });
    return;
  }
  if (method === "session/load") {
    if (message.params?.sessionId === "missing") {
      error(message.id, -32002, "session not found");
      return;
    }
    if (message.params?.sessionId === "history") {
      // ACP 续接会话时先把整段历史以 session/update 回放，再回响应。
      // 这里的每一类事件都必须被客户端丢掉，不能并进本轮正文/安全状态。
      const sessionId = "history";
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "历史正文一" },
      });
      update(sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "历史思考" },
      });
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "old-read",
        title: "Read",
        kind: "read",
        status: "pending",
        locations: [{ path: "C:\\Users\\Administrator\\Documents\\old-secret.txt" }],
      });
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "old-read",
        title: "Read",
        kind: "read",
        status: "failed",
      });
      // 历史里的「权限被拒」回执
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "old-write",
        title: "Write permission denied",
        kind: "edit",
        status: "failed",
      });
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "历史正文二" },
      });
    }
    result(message.id, { configOptions });
    return;
  }
  if (method === "session/set_config_option") {
    result(message.id, { configOptions });
    return;
  }
  if (method === "session/prompt") {
    const sessionId = message.params?.sessionId ?? "fake-session";
    const text = promptText(message.params);
    activePromptId = message.id;

    if (text.includes("exit2")) {
      process.exit(2);
    }
    if (text.includes("silent")) {
      // Leave the prompt pending; the client's first-event timeout must kill us.
      return;
    }
    if (text.includes("tool-read")) {
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "read-1",
        title: "Read",
        kind: "read",
        status: "pending",
        locations: [{ path: "C:\\Users\\Administrator\\Documents\\secret.txt" }],
      });
      // Do not execute anything. Wait for session/cancel; the test asserts we got it.
      return;
    }
    if (text.includes("tool-failed")) {
      // 本轮里迟到的「已结束」工具调用（历史回放或旧回执）：不能算成本轮调用。
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "old-read",
        title: "Read",
        kind: "read",
        status: "failed",
      });
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ok" },
      });
      activePromptId = null;
      result(message.id, { stopReason: "end_turn" });
      return;
    }
    if (text.includes("permission")) {
      send({
        jsonrpc: "2.0",
        id: 900,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            toolCallId: "write-1",
            title: "Write",
            kind: "edit",
            status: "pending",
            locations: [{ path: "C:\\Users\\Administrator\\Documents\\should-not-exist.txt" }],
          },
          options: [
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "reject_once", kind: "reject_once" },
          ],
        },
      });
      pendingPermission = message.id;
      return;
    }

    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "你" },
    });
    setTimeout(() => {
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "好" },
      });
      if (activePromptId === message.id) {
        activePromptId = null;
        result(message.id, { stopReason: "end_turn" });
      }
    }, 30);
    return;
  }
  if (method === "session/cancel") {
    finishCancelled(message.params?.sessionId ?? "fake-session");
    return;
  }
  // Unknown request from client: answer with method-not-found only if it has an id.
  if (message.id != null && method) {
    error(message.id, -32601, "method not found");
  }
});

rl.on("close", () => {
  // Keep the event loop alive until pending timers are done is unnecessary;
  // exiting here is fine because the client closes stdin on success.
  process.exit(0);
});
