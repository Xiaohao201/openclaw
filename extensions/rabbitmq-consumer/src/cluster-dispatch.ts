import amqp from "amqplib";
import { createWorkflow } from "./cluster-workflow.js";
import type { ClusterSettings } from "./cluster.js";
import type { HistoryManager } from "./history-manager.js";
import type { MercureEventPusher } from "./mercure-pusher.js";
import type { ChatCancelMessage, ChatMessage, RabbitMqConfig } from "./types.js";

const silent = async () => true;
export const internalDelivery: MercureEventPusher = {
  pushText: silent,
  pushProgress: silent,
  pushStep: silent,
  pushCitations: silent,
  pushDone: silent,
  pushReportCreated: silent,
  pushError: silent,
};
export function serviceQueue(queue: string, namespace: string, service: string) {
  return [queue, namespace, "jobs", service].join(".");
}
async function publishStep(config: RabbitMqConfig, queue: string, turn: ChatCancelMessage) {
  const connection = await amqp.connect(
    {
      hostname: config.host,
      port: config.port,
      username: config.user,
      password: config.password,
      heartbeat: 30,
    },
    { timeout: 10000 },
  );
  // The confirmation promise rejects on channel/connection failure.
  connection.on("error", () => {});
  try {
    const channel = await connection.createConfirmChannel();
    channel.on("error", () => {});
    await channel.assertQueue(queue, {
      durable: true,
      arguments: { "x-single-active-consumer": true },
    });
    let returned = false;
    channel.once("return", () => {
      returned = true;
    });
    channel.sendToQueue(
      queue,
      Buffer.from(
        JSON.stringify({ id: turn.historyId, user_id: turn.userId, session_id: turn.sessionId }),
      ),
      { persistent: true, mandatory: true },
    );
    await channel.waitForConfirms();
    if (returned) {
      throw new Error("Unroutable workflow step");
    }
  } finally {
    await connection.close().catch(() => {});
  }
}
export function createDispatch(
  config: RabbitMqConfig,
  settings: ClusterSettings,
  history: Pick<HistoryManager, "getRecord">,
  cancel: (turn: ChatCancelMessage) => Promise<void>,
) {
  const workflow = createWorkflow({
    read: (id) => history.getRecord(id, undefined, true),
    cancel,
    services: settings.workflow?.allowed,
    timeoutMs: (settings.workflow?.timeoutSeconds ?? 1800) * 1000,
    publish: (service, _id, turn) =>
      publishStep(config, serviceQueue(config.queue, settings.namespace, service), turn),
  });
  return async (
    chat: ChatMessage,
    service: string | undefined,
    signal: AbortSignal,
    loss: AbortSignal,
  ) => {
    if (service) {
      const step = await workflow.child(chat, service);
      // Service queues carry ids only. Never inherit message text, permissions, topics,
      // custom skills or template selectors from a job notification.
      const message: ChatMessage = {
        historyId: chat.historyId,
        userId: chat.userId,
        sessionId: chat.sessionId,
        message: step.message,
        useMemory: false,
        useWebsearch: false,
      };
      return { message, inputs: step.inputs };
    }
    if (/^wf-\d+-\d+$/iu.test(chat.sessionId)) {
      throw new Error("Reserved workflow session");
    }
    return { message: chat, inputs: await workflow.coordinate(chat, signal, loss) };
  };
}
