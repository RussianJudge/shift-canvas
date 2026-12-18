import type { MetricOptions } from "./metrics";
import type { Employee } from "./types";

export type TransferRoster = {
  schedules: Array<{ id: string; name: string; employees: Pick<Employee, "id" | "name" | "role" | "competencyIds">[] }>;
  competencies: MetricOptions["competencies"];
};

type TransferProjection = {
  competencyId: string;
  code: string;
  colorToken: string;
  sourceCount: number;
  targetCount: number;
  nextSourceCount: number;
  nextTargetCount: number;
  included: boolean;
  improvesTarget: boolean;
};

export type TransferSuggestion = {
  employeeId: string;
  employeeName: string;
  employeeRole: string;
  sourceScheduleName: string;
  targetScheduleName: string;
  score: number;
  matchedCompetencyIds: string[];
  projections: TransferProjection[];
};

/** Precomputes per-team qualified staff counts for transfer planning. */
function buildQualifiedCountMap(snapshot: TransferRoster) {
  return Object.fromEntries(
    snapshot.schedules.map((schedule) => [
      schedule.id,
      Object.fromEntries(
        snapshot.competencies.map((competency) => [
          competency.id,
          schedule.employees.filter((employee) => employee.competencyIds.includes(competency.id)).length,
        ]),
      ),
    ]),
  ) as Record<string, Record<string, number>>;
}

/**
 * Scores the best single-person move from one shift to another for a selected
 * set of competencies. Higher scores favor teams that gain scarce coverage
 * without overly hollowing out the source shift.
 */
export function getTransferSuggestions({
  snapshot,
  sourceScheduleId,
  targetScheduleId,
  selectedCompetencyIds,
}: {
  snapshot: TransferRoster;
  sourceScheduleId: string;
  targetScheduleId: string;
  selectedCompetencyIds: string[];
}) {
  if (
    !sourceScheduleId ||
    !targetScheduleId ||
    sourceScheduleId === targetScheduleId ||
    selectedCompetencyIds.length === 0
  ) {
    return [];
  }

  const sourceSchedule = snapshot.schedules.find((schedule) => schedule.id === sourceScheduleId);
  const targetSchedule = snapshot.schedules.find((schedule) => schedule.id === targetScheduleId);

  if (!sourceSchedule || !targetSchedule) {
    return [];
  }

  const competencyMap = Object.fromEntries(snapshot.competencies.map((competency) => [competency.id, competency]));
  const qualifiedCountMap = buildQualifiedCountMap(snapshot);
  const suggestions: TransferSuggestion[] = [];

  for (const employee of sourceSchedule.employees) {
    const matchedCompetencyIds = selectedCompetencyIds.filter((competencyId) =>
      employee.competencyIds.includes(competencyId),
    );

    if (matchedCompetencyIds.length === 0) {
      continue;
    }

    const projections = selectedCompetencyIds
      .map((competencyId) => {
        const competency = competencyMap[competencyId];

        if (!competency) {
          return null;
        }

        const sourceCount = qualifiedCountMap[sourceScheduleId]?.[competencyId] ?? 0;
        const targetCount = qualifiedCountMap[targetScheduleId]?.[competencyId] ?? 0;
        const included = matchedCompetencyIds.includes(competencyId);
        const nextSourceCount = sourceCount - Number(included);
        const nextTargetCount = targetCount + Number(included);

        return {
          competencyId,
          code: competency.code,
          colorToken: competency.colorToken,
          sourceCount,
          targetCount,
          nextSourceCount,
          nextTargetCount,
          included,
          improvesTarget: included && nextTargetCount > targetCount,
        } satisfies TransferProjection;
      })
      .filter((projection): projection is TransferProjection => Boolean(projection));

    const score =
      projections.reduce((total, projection) => {
        if (!projection.included) {
          return total;
        }

        const targetNeedWeight =
          projection.targetCount === 0 ? 2.6 : 1.6 / (projection.targetCount + 1);
        const balanceWeight = projection.targetCount < projection.sourceCount ? 0.9 : 0.2;
        const sourcePenalty =
          projection.sourceCount <= 1 ? 2.4 : 0.8 / projection.sourceCount;
        const overswingPenalty =
          projection.nextSourceCount < projection.targetCount ? 0.45 : 0;

        return total + targetNeedWeight + balanceWeight - sourcePenalty - overswingPenalty;
      }, 0) + matchedCompetencyIds.length * 0.35;

    suggestions.push({
      employeeId: employee.id,
      employeeName: employee.name,
      employeeRole: employee.role,
      sourceScheduleName: sourceSchedule.name,
      targetScheduleName: targetSchedule.name,
      score,
      matchedCompetencyIds,
      projections,
    });
  }

  const topMatchCount = suggestions.reduce(
    (best, suggestion) => Math.max(best, suggestion.matchedCompetencyIds.length),
    0,
  );

  return suggestions
    .filter((suggestion) => suggestion.matchedCompetencyIds.length === topMatchCount)
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.matchedCompetencyIds.length - left.matchedCompetencyIds.length ||
        left.employeeName.localeCompare(right.employeeName),
    );
}
