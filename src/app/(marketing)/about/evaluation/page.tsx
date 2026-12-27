import { getTranslations } from "next-intl/server";

import { EvaluationResults } from "~/components/evaluation/EvaluationResults";
import summary from "~/data/evaluation/summary.json";

export async function generateMetadata() {
  const t = await getTranslations("evaluationPage");
  return { title: t("metaTitle"), description: t("lead") };
}

/**
 * The AI evaluation results. The summary is the committed
 * `src/data/evaluation/summary.json`, imported statically: the page makes no
 * request and calls no model.
 */
export default function EvaluationPage() {
  return <EvaluationResults summarySource={summary} />;
}
