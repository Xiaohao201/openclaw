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

The consumer retries failed receipt and handoff writes with backoff until the
writer recovers or the service stops. These retries never reissue the prompt.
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
