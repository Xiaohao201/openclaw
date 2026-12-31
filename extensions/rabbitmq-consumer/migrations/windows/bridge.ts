import fs from "node:fs/promises";
import path from "node:path";
import { receiptFor, scanSources } from "../minio-archive.js";
import {
  browserRows,
  chatText,
  exportSelection,
  previewFile,
  readBrowserIndex,
} from "../minio-browser.js";
import { runMigration, sessionLocks, storageConfig } from "../minio-cli.js";

function emit(event: Record<string, unknown>) {
  process.stdout.write(JSON.stringify(event) + "\n");
}

function required(key: string) {
  const value = process.env[key];
  if (!value) {
    throw new Error("Missing input");
  }
  return value;
}

const reasons: Record<string, string> = {
  "invalid-identity": "标识异常",
  "case-collision": "标识大小写冲突",
  "workflow-review": "工作流需核对",
  "latest-not-completed": "最后一次对话未完成",
  "missing-source": "缺少本地会话或工作区",
  "ambiguous-legacy-index": "旧索引指向多个会话",
  "legacy-answer-mismatch": "最新回答与历史表不一致",
  "index-or-transcript-review": "索引、路径或会话记录需核对",
  "artifact-quota-or-path": "附件路径或容量异常",
  "already-initialized-or-busy": "已有其他版本或正在使用",
};

async function browse(action: string, receipt: string) {
  const { archive, namespace } = storageConfig();
  const { createPrivateStore } = await import("../../src/cluster-oss.runtime.js");
  const store = createPrivateStore(archive, "archive");
  try {
    const { catalog, deferred } = await readBrowserIndex(store, namespace, receipt);
    if (action === "browse") {
      let aliasWarnings = 0;
      const rows = await browserRows(store, namespace, catalog, () => {
        aliasWarnings++;
      });
      for (let i = 0; i < rows.length; i += 128) {
        emit({ entries: rows.slice(i, i + 128) });
      }
      emit({ deferred, files: catalog.files.length, aliasWarnings });
      return;
    }
    const key = required("MIG_SELECTION");
    if (action === "preview") {
      const bytes = await previewFile(store, namespace, catalog, key);
      const step = 256 * 1024;
      for (let i = 0; i < bytes.length; i += step) {
        emit({ block: bytes.subarray(i, i + step).toString("base64") });
      }
      if (key.toLowerCase().endsWith(".jsonl")) {
        emit({ dialogue: chatText(bytes.toString("utf8")) });
      }
      return;
    }
    const downloaded = await exportSelection(
      store,
      namespace,
      catalog,
      key,
      required("MIG_DEST"),
      action === "download" ? "file" : "folder",
    );
    emit({ downloaded });
  } finally {
    store.close?.();
  }
}
async function main() {
  const action = required("MIG_COMMAND");
  const receipt = process.env.MIG_RECEIPT;
  const plan = process.env.MIG_PLAN;
  let saved = "";
  function status(event: Record<string, unknown>) {
    if (typeof event.onlineIndex === "string") {
      emit({ onlineIndex: event.onlineIndex });
    }
    if (event.transfer) {
      emit({ transfer: event.transfer });
    }
    if (event.expectedReceipt) {
      if (event.expectedReceipt !== receipt) {
        throw new Error("Source changed after scan");
      }
      emit({
        message:
          action === "finish"
            ? "正在完整回读归档，核对源文件及历史后再初始化会话…"
            : "正在写入归档，请保持源目录停写…",
      });
    }
    if (typeof event.receipt === "string") {
      saved = event.receipt;
      emit({
        receipt: saved,
        message:
          action === "sync"
            ? "最终归档清单已写入。请核对计划，继续完成校验。"
            : action === "apply"
              ? "归档已上传。正在回读校验并初始化符合条件的会话…"
              : "归档已上传，正在回读校验…",
      });
    }
    if (typeof event.verifiedWindows === "number") {
      emit({ verified: event.verifiedWindows, review: event.requiresReview });
    }
    if (event.archiveVerified && event.files !== undefined) {
      emit({ files: event.files, bytes: event.bytes });
    }
  }
  const run = (...args: string[]) => runMigration(args, status, "all-local");
  if (["browse", "preview", "download", "download-folder"].includes(action) && receipt) {
    await browse(action, receipt);
  } else if (action === "scan") {
    const stateDir = path.resolve(required("OC_STATE"));
    const c = await scanSources({
      stateDir,
      workspaceDir: path.join(stateDir, "workspace"),
      coverage: "all-local",
    });
    const locks = sessionLocks(c);
    const roots = c.directories.filter((x) => /^workspace(?:-[^/]+)?$/u.test(x));
    emit({
      files: c.files.length,
      bytes: c.files.reduce((n, v) => n + v.bytes, 0),
      trees: c.directories.filter((x) => /^(agents\/[^/]+\/)?sessions$/u.test(x)).length,
      roots: roots.slice(0, 50),
      rootCount: roots.length,
      locks: locks.slice(0, 100),
      lockCount: locks.length,
      rabbit: c.directories.filter((x) => /^workspace\/rabbitmq-[^/]+$/u.test(x)).length,
      scanReceipt: receiptFor(c),
    });
  } else if (action === "prestage") {
    await run("prestage");
  } else if ((action === "plan" || action === "sync") && plan) {
    await run(action, plan);
    // This report was created exclusively above. Never pass paths or credentials from it to the engine.
    const report = JSON.parse(await fs.readFile(plan, "utf8"));
    emit({
      eligible: report.candidates.length,
      review: report.review.length,
      archiveOnly: report.archiveOnly.length,
      plannedReceipt: report.receipt,
      issues: report.review
        .slice(0, 100)
        .map(
          (r: { historyId: string; reason: string }) =>
            "历史 ID " +
            r.historyId.replace(/\D/gu, "").slice(0, 24) +
            "   " +
            (reasons[r.reason] ?? "需要核对"),
        ),
    });
  } else if (action === "finish" && plan && receipt) {
    await run("finish", plan);
  } else if (action === "apply" && plan) {
    await run("apply", plan);
    emit({ message: "正在独立复核归档、工作区文件与 MySQL 会话记录…" });
    await run("verify", plan);
  } else if (action === "verify" && plan) {
    await run("verify", plan);
  } else if (action === "archive" && receipt) {
    await run("archive");
  } else if (action === "verify-archive" && receipt) {
    await run("verify-archive", receipt);
  } else if (action === "restore" && receipt) {
    await run("restore", receipt, required("MIG_DEST"));
  } else {
    throw new Error("Missing input");
  }
  emit({ done: true });
}

// Never forward arbitrary MySQL, SDK or filesystem error text to the UI.
function explain(error: unknown) {
  const e = error as {
    code?: string;
    name?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const code = e.code ?? e.name ?? "";
  const msg = e.message ?? "";
  if (msg === "Preview limit") {
    return "文件超过预览大小上限，请下载后查看。";
  }
  if (msg === "Missing selection") {
    return "所选路径不在当前索引内，请重新加载目录。";
  }
  if (msg === "Invalid export destination") {
    return "请选择新的本地下载位置。";
  }
  if (msg === "Conflicting archive paths") {
    return "归档存在重名或大小写冲突，无法安全导出。";
  }
  if (msg.startsWith("Session lock")) {
    return "发现会话锁。请停止写入并重新扫描，勿直接删除锁。";
  }
  if (/Source changed|history changed|Conversation changed/u.test(msg)) {
    return "来源、历史或目标与计划不一致。请保持停写，重新执行最终增量同步。";
  }
  if (/archive receipt/u.test(msg)) {
    return "归档凭据格式不正确，请粘贴完整的校验值和长度。";
  }
  if (/No local session/u.test(msg)) {
    return "未发现会话或工作区，请选择运行 OpenClaw 的账号实际使用的状态目录。";
  }
  if (/link|archive entry/u.test(msg)) {
    return "目录中存在链接、硬链接或特殊文件，已中止。请检查源目录，工具不会跟随链接。";
  }
  if (/outside the source/u.test(msg)) {
    return "计划目录必须位于源目录之外。";
  }
  if (/Corrupt|verification failed|Conflicting|does not match/u.test(msg)) {
    return "校验失败或目标已存在冲突版本。请保留原始数据并核对计划和目标。";
  }
  if (/catalog exceeds/u.test(msg)) {
    return "归档清单超过 100 MiB，未能完成。请保留源数据。";
  }
  if (
    code === "ER_ACCESS_DENIED_ERROR" ||
    code === "ER_DBACCESS_DENIED_ERROR" ||
    code === "ER_TABLEACCESS_DENIED_ERROR"
  ) {
    return "MySQL 拒绝访问，请检查迁移账号与表权限。";
  }
  if (code.startsWith("ER_")) {
    return (
      "MySQL 操作失败，请核对 agentscope_service 的表结构及权限。" +
      (/^ER_[A-Z0-9_]+$/u.test(code) ? code : "")
    );
  }
  if (e.$metadata?.httpStatusCode === 403 || code === "AccessDenied") {
    return "MinIO 拒绝访问。请检查当前账号的密钥和对应前缀的权限。";
  }
  if (e.$metadata?.httpStatusCode === 404) {
    return "未找到桶或归档对象。请核对地址、命名空间及归档凭据。";
  }
  if (e.$metadata?.httpStatusCode) {
    return "MinIO 返回 HTTP " + e.$metadata.httpStatusCode + "，请核对服务和权限。";
  }
  if (
    [
      "ECONNREFUSED",
      "ENOTFOUND",
      "ETIMEDOUT",
      "EHOSTUNREACH",
      "ECONNRESET",
      "TimeoutError",
    ].includes(code)
  ) {
    return "连接失败。请检查当前步骤对应的 MySQL 或 MinIO 地址、端口和网络。";
  }
  if (code === "ENOENT") {
    return "文件夹或计划不存在，请核对服务账号的实际目录。";
  }
  if (code === "EEXIST") {
    return "目标已存在。请使用新目录，工具不会覆盖已有文件。";
  }
  if (code === "ENOSPC") {
    return "磁盘空间不足，请保留源文件并释放空间。";
  }
  if (["EACCES", "EPERM", "EBUSY"].includes(code)) {
    return "无法访问本地文件。请检查当前账号权限和文件占用。";
  }
  if (code === "ZodError") {
    return "配置、文件名或归档格式无效，请检查地址、标识和源目录。";
  }
  return "操作未完成。请核对源文件、网络及权限，排查后可重试。";
}

main().catch((error: unknown) => {
  emit({ error: explain(error) });
  process.exitCode = 1;
});
