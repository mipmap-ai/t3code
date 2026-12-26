import { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { UltraQuestionContext, UltraQuestionLookup } from "@t3tools/contracts/ultraQuestions";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

const decodeQuestion = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2UserInputQuestion),
);
const decodeAnswers = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  ),
);
const normalize = (s: string) => s.trim().replace(/\s+/gu, " ").toLowerCase();
const terms = (s: string) =>
  new Set(
    normalize(s)
      .match(/[\p{L}\p{N}]{4,}/gu)
      ?.filter(
        (word) =>
          ![
            "what",
            "when",
            "which",
            "should",
            "would",
            "could",
            "that",
            "this",
            "with",
            "from",
            "want",
            "have",
            "your",
            "choose",
            "prefer",
            "please",
            "like",
            "option",
          ].includes(word),
      ),
  );
function relationship(a: OrchestrationV2UserInputQuestion, b: OrchestrationV2UserInputQuestion) {
  const sameText = normalize(a.question) === normalize(b.question);
  const options = (q: OrchestrationV2UserInputQuestion) =>
    q.options.map((o) => [o.label, o.description, o.value, o.preview]);
  if (
    sameText &&
    a.header === b.header &&
    JSON.stringify(options(a)) === JSON.stringify(options(b)) &&
    a.allowCustomAnswer === b.allowCustomAnswer
  )
    return "exact";
  const left = terms(a.header + " " + a.question);
  const overlap = [...terms(b.header + " " + b.question)].filter((term) => left.has(term));
  return sameText ||
    overlap.length >= 3 ||
    (overlap.length >= 2 && normalize(a.header) === normalize(b.header))
    ? "related"
    : null;
}
interface Row {
  readonly thread_id: string;
  readonly title: string;
  readonly runtime_request_id: string;
  readonly question: string;
  readonly answers: string | null;
  readonly status: string;
}
function questionMatches(current: OrchestrationV2UserInputQuestion, rows: readonly Row[]) {
  const pending: Array<UltraQuestionContext["pending"][number]> = [];
  const decisions: Array<UltraQuestionContext["decisions"][number]> = [];
  for (const row of rows) {
    const other = Option.getOrNull(decodeQuestion(row.question));
    if (!other || other.multiSelect) continue;
    const match = relationship(current, other);
    if (!match) continue;
    const source = {
      threadId: ThreadId.make(row.thread_id),
      title: row.title.slice(0, 120),
      requestId: RuntimeRequestId.make(row.runtime_request_id),
      question: other.question.slice(0, 512),
    };
    if (row.status === "pending") {
      if (!pending.some((item) => item.threadId === source.threadId)) pending.push(source);
      continue;
    }
    if (row.status !== "resolved") continue;
    const answers = Option.getOrNull(decodeAnswers(row.answers));
    const value = answers?.[other.id];
    const selected = typeof value === "string" ? value : value?.length === 1 ? value[0] : undefined;
    if (!selected) continue;
    const options = other.options.filter((o) => (o.value ?? o.label) === selected);
    const answer = options.length === 1 ? options[0]?.label : undefined;
    if (!answer || answer.length > 120) continue;
    decisions.push({ ...source, answer, exact: match === "exact" });
  }
  return {
    pending: pending.slice(0, 8),
    decisions: decisions.sort((a, b) => Number(b.exact) - Number(a.exact)).slice(0, 3),
  };
}

export const readQuestionContext = Effect.fn("UltraQuestions.read")(function* (
  input: UltraQuestionLookup,
) {
  const sql = yield* SqlClient.SqlClient;
  const [target] = yield* sql<{ project_id: string; question: string }>`
    SELECT t.project_id,json_extract(i.payload_json,'$.questions[0]') AS question
    FROM orchestration_v2_projection_runtime_requests r
    JOIN orchestration_v2_projection_threads t ON t.thread_id=r.thread_id
    JOIN orchestration_v2_projection_turn_items i ON i.node_id=r.node_id AND i.thread_id=t.thread_id
    WHERE r.runtime_request_id=${input.requestId} AND r.thread_id=${input.threadId}
    AND t.archived_at IS NULL AND t.deleted_at IS NULL AND r.status='pending' AND r.kind='user_input'
    AND i.type='user_input_request' AND json_extract(i.payload_json,'$.requestId')=r.runtime_request_id
    AND json_array_length(i.payload_json,'$.questions')=1 LIMIT 1`;
  if (!target) return null;
  const current = Option.getOrNull(decodeQuestion(target.question));
  if (!current || current.multiSelect) return null;
  // Message-mode dispatch marks even an agent response as a user message.
  // Only live responses preserve the responder stamped by the host.
  const rows = yield* sql<Row>`
    WITH recent AS MATERIALIZED (
      SELECT thread_id,title FROM orchestration_v2_projection_threads
      WHERE project_id=${target.project_id} AND thread_id!=${input.threadId}
      AND archived_at IS NULL AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 128
    ), requests AS MATERIALIZED (
      SELECT t.title,r.thread_id,r.runtime_request_id,r.node_id,r.status,r.payload_json
      FROM recent t CROSS JOIN orchestration_v2_projection_runtime_requests r ON r.thread_id=t.thread_id
      WHERE r.kind='user_input' AND r.status IN ('resolved','pending')
      AND (json_extract(r.payload_json,'$.responseCapability.type')='live'
        OR (r.status='pending' AND json_extract(r.payload_json,'$.responseCapability.type')='message'))
      ORDER BY r.status ASC,r.created_at DESC LIMIT 128
    )
    SELECT r.title,r.thread_id,r.runtime_request_id,r.status,
      json_extract(i.payload_json,'$.questions[0]') AS question,
      json_extract(r.payload_json,'$.answers') AS answers
    FROM requests r CROSS JOIN orchestration_v2_projection_turn_items i ON i.node_id=r.node_id AND i.thread_id=r.thread_id
    WHERE i.type='user_input_request' AND json_extract(i.payload_json,'$.requestId')=r.runtime_request_id
    AND json_array_length(i.payload_json,'$.questions')=1
    AND (r.status='pending' OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_messages m
      WHERE m.message_id='async-answer:'||r.runtime_request_id AND m.thread_id=r.thread_id
      AND json_extract(m.payload_json,'$.createdBy')='user' AND json_array_length(m.payload_json,'$.attachments')=0
    )) ORDER BY json_extract(r.payload_json,'$.resolvedAt') DESC`;
  const waits = yield* sql<{ thread_id: string; title: string; tool: string }>`
    SELECT DISTINCT t.thread_id,t.title,json_extract(i.payload_json,'$.toolName') AS tool
    FROM orchestration_v2_projection_threads t
    JOIN orchestration_v2_projection_turn_items i ON i.thread_id=t.thread_id
    JOIN orchestration_v2_projection_runs run ON run.run_id=i.run_id AND run.thread_id=t.thread_id
    WHERE t.project_id=${target.project_id} AND t.thread_id!=${input.threadId}
    AND t.deleted_at IS NULL AND t.archived_at IS NULL AND run.status='running'
    AND i.type='dynamic_tool' AND i.status IN ('running','waiting')
    AND json_extract(i.payload_json,'$.input.threadId')=${input.threadId}
    AND json_extract(i.payload_json,'$.input.environmentId') IS NULL LIMIT 8`;
  const waiting = waits
    .filter((w) => resolveT3McpToolId(w.tool) === "t3_thread_wait")
    .map((w) => ({ threadId: ThreadId.make(w.thread_id), title: w.title.slice(0, 120) }));
  return { ...questionMatches(current, rows), waiting };
});
