# RabbitMQ chat cancellation

The consumer starts cancellation handling with the Gateway. Keep using the
existing Gateway service or `pnpm openclaw gateway run`. The writer must allow
SELECT and UPDATE on the history table. State lives in the existing metadata
JSON. No schema migration or separate worker is required.

## Delivery and recovery

The control queue is independent of the chat queue. A control matches the
history ID, user ID, and session ID. A local match stops visible output and
releases the conversation lane immediately. Other instances see the intent
through a batched read on the writer. During database outages, new work waits
for its initial check and failed checks back off to 30 seconds.

Before dispatch the consumer records a unique `rabbitRunId` and `rabbitRunOwner`.
Redelivery skips a claimed turn, including after a lost dispatch response.
If a process stops between the claim and dispatch, verify the run and any
external effects manually before submitting a new request.

| Metadata                             | Meaning                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `cancelRequested`                    | The stop request has been recorded.                                                                     |
| `cancellationStatus=cancelling`      | The consumer is requesting an abort.                                                                    |
| `cancellationStatus=cancel_accepted` | The runtime accepted the abort. Execution may still be active.                                          |
| `cancellationStatus=cancel_timeout`  | The run has no confirmed end. The consumer saves this state before acknowledging the original delivery. |
| `cancellationStatus=cancelled`       | The turn stopped before dispatch or the Gateway reported a terminal result after a stop request.        |
| `cancelReviewAt`                     | Automatic checks ended without confirmation. Operator review is required.                               |

Each cancellation receipt, terminal update, or review write gets at most five
MySQL attempts, including the first. Waits are 1, 2, 4, and 8 seconds.
The startup scan uses the same budget per page. Legacy identity reads use
the history reader's own four-attempt limit. These operations never reissue
the prompt. Regular cancellation polling remains active for live turns.

Duplicate controls for the same history ID, user, and session share one
in-flight receipt write. Each consumer remembers the latest 1,024 durable
receipts. This cache only skips redundant writes. An active turn still receives
the stop signal immediately. Terminal status writes remain independent.
The `consecutiveFailures` counter refers to the shared live-turn database
poll and resets after a successful check.

After the fifth failure, the consumer saves the cancellation metadata under
`rabbitmq-cancellations/<owner>/` in the Gateway state directory before
acknowledging the delivery. Keep that directory on persistent storage.
Only this Gateway can see a local cancellation until the writer accepts it.
The consumer replays queued updates at startup and once after a successful
writer poll. A failed replay marked `next=restart` stays on disk for the next
restart. Check the writer and preserve the state directory when restarting.
If the local save also fails or a legacy identity cannot be read, the delivery
stays unacknowledged for broker redelivery when the channel closes.

For `Cancellation persistence unavailable`, check `operation`, `historyId`
or the recovery cursor `afterId`, `attempt`, `elapsedMs`, and `code`.
Elapsed time includes queuing. Compare it with writer slow queries, lock
waits, and Gateway event-loop delays in the same time window.

An unconfirmed local run keeps its execution slot and credit reservation.
On the same host, state directory, and queue, startup resumes pending checks
without issuing more aborts. Prior-process records do not consume local slots.
Runs that predate the persisted claim cannot be recovered automatically.

## Configuration

All settings are optional under `plugins.entries.rabbitmq-consumer.config.chat`.

| Setting                   | Default | Behavior                                                                                                 |
| ------------------------- | ------: | -------------------------------------------------------------------------------------------------------- |
| `cancelMaxRetries`        |       5 | Retries after the immediate request, with exponential backoff and jitter. Acceptance stops retries.      |
| `cancelTimeoutSeconds`    |      60 | Time from observing cancellation to the background handoff. Healthy turns have no cancellation deadline. |
| `cancellationPollSeconds` |       2 | Interval between batched writer checks for active turns.                                                 |
| `cancelReconcileSeconds`  |      30 | Interval between background checks of up to 20 runs per batch.                                           |
| `cancelReviewSeconds`     |     600 | Cancellation age at which an unresolved run is flagged for review on its next background check.          |

## Operator review

Search logs for `Cancellation needs manual review` and correlate `historyId`
and `runId` with the Gateway lifecycle and the downstream operation. Check any
messages, uploads, or submissions before considering a retry. Cancellation
cannot undo a completed external action. Check the credit ledger for a retained
reservation after a process restart. The consumer only settles late usage
automatically while it still owns the original in-memory reservation.

The `quarantined` count represents local execution slots kept unavailable
after review is requested. If capacity is exhausted, investigate the affected
runs and restart the Gateway under the existing service procedure once it is
safe to stop the worker. A restart alone does not prove cancellation.
