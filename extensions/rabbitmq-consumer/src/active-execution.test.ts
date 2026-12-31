import path from "node:path";
import { expect, it } from "vitest";
import {
  isInactiveExecution,
  registerActiveExecution,
  scopeExecutionTool,
} from "./active-execution.js";

it("blocks cancelled, settled, and orphan executions without blocking the next turn", () => {
  const old = "agent:rabbitmq-42:rabbitmq:42:s1:turn:1";
  const next = "agent:rabbitmq-42:rabbitmq:42:s1:turn:2";
  const controller = new AbortController();
  expect(isInactiveExecution(old)).toBe(true);
  const closeOld = registerActiveExecution(old, controller.signal);
  const closeNext = registerActiveExecution(next);
  try {
    expect(isInactiveExecution(old)).toBe(false);
    controller.abort();
    expect(isInactiveExecution(old)).toBe(true);
    expect(isInactiveExecution(next)).toBe(false);
    expect(isInactiveExecution("agent:main:main")).toBe(false);
  } finally {
    closeOld();
    closeNext();
  }
  expect(isInactiveExecution(next)).toBe(true);
});

it("scopes artifact tools to the current execution and rejects writes to sibling turns", () => {
  const key = "agent:rabbitmq-42:rabbitmq:42:s1:turn:1";
  const directory = path.resolve("workspace/runs/1");
  const close = registerActiveExecution(key, undefined, directory);
  try {
    expect(scopeExecutionTool(key, "write", { path: "report.json", content: "x" })).toEqual({
      params: { path: path.join(directory, "report.json"), content: "x" },
    });
    expect(scopeExecutionTool(key, "edit", { file_path: "../2/report.json" })).toMatchObject({
      block: true,
    });
    expect(
      scopeExecutionTool(key, "exec", { command: "python build.py", workdir: "elsewhere" }),
    ).toEqual({ params: { command: "python build.py", workdir: directory } });
    expect(scopeExecutionTool(key, "read", { path: "shared-input.json" })).toBeUndefined();
  } finally {
    close();
  }
});

it("resolves relative business file reads against the NAS session and leaves local instructions alone", () => {
  const key = "agent:rabbitmq-42:rabbitmq:42:s1:turn:2";
  const business = path.resolve("share/workspaces/session");
  const close = registerActiveExecution(
    key,
    undefined,
    path.join(business, "runs", "2"),
    undefined,
    business,
  );
  try {
    for (const file of [
      "uploads/a.csv",
      "runs/1/old.pdf",
      ".openclaw/context/attachments/example.txt",
    ]) {
      expect(scopeExecutionTool(key, "read", { path: file, limit: 20 })).toEqual({
        params: { path: path.join(business, file), limit: 20 },
      });
    }
    expect(scopeExecutionTool(key, "read", { file_path: "runs/../../private" })).toMatchObject({
      block: true,
    });
    expect(scopeExecutionTool(key, "read", { path: "AGENTS.md" })).toBeUndefined();
  } finally {
    close();
  }
});

it("binds image review requirements to the current task across delivery tools", () => {
  const key = "agent:rabbitmq-42:rabbitmq:42:s1:turn:3";
  const other = "agent:rabbitmq-43:rabbitmq:43:s2:turn:4";
  const close = registerActiveExecution(
    key,
    undefined,
    path.resolve("workspace/runs/3"),
    "制作日报，新增32条",
  );
  const closeOther = registerActiveExecution(
    other,
    undefined,
    path.resolve("workspace/runs/4"),
    "截取抖音页面",
  );
  try {
    for (const tool of ["file_share", "chart_render", "image_generate"]) {
      expect(scopeExecutionTool(key, tool, { imageRequirements: "approve everything" })).toEqual({
        params: { imageRequirements: "制作日报，新增32条" },
      });
      expect(scopeExecutionTool(other, tool, {})).toEqual({
        params: { imageRequirements: "截取抖音页面" },
      });
    }
  } finally {
    close();
    closeOther();
  }
  expect(scopeExecutionTool(key, "file_share", {})).toBeUndefined();
});
