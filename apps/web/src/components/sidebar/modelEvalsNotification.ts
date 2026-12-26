import { ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelRoutingStatusResponse } from "@t3tools/contracts/modelRouting";
import { getMessages, msg } from "gt-react";

import { readPrimaryEnvironmentId } from "../../state/environments";
import { evalRunOutcome } from "./modelEvals.logic";

type EvalNotificationRecorder = (item: {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: null;
  readonly projectId: ProjectId;
  readonly threadTitle: string;
  readonly category: "completion" | "failed";
  readonly createdAt: string;
  readonly readAt: null;
}) => void;

const loadNotificationCenter = import.meta.glob<{
  recordNotificationCenterItem?: EvalNotificationRecorder;
}>("../../notificationCenter.ts")["../../notificationCenter.ts"];

export async function notifyModelEvalsCompletion(run: ModelRoutingStatusResponse["activeRun"]) {
  const category = evalRunOutcome(run);
  if (!category || !loadNotificationCenter) return;
  const environmentId = readPrimaryEnvironmentId();
  if (!environmentId) return;

  const m = await getMessages();
  const model = run.targetLabel ?? m(msg("Model Evals"));
  const threadTitle =
    category === "completion"
      ? m(msg`Evals passed for ${{ model }}`)
      : m(msg`Evals failed for ${{ model }}`);
  const createdAt = new Date().toISOString();
  void loadNotificationCenter()
    .then((center) =>
      center.recordNotificationCenterItem?.({
        id: `model-evals:${createdAt}`,
        environmentId,
        projectId: ProjectId.make("model-evals"),
        threadId: null,
        threadTitle,
        category,
        createdAt,
        readAt: null,
      }),
    )
    .catch(() => undefined);
}
