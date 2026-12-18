import { Suspense, type ReactNode } from "react";

import {
  MetricsCompetenciesSection,
  MetricsFatigueSection,
  MetricsSectionError,
  MetricsFragilitySection,
  MetricsOvertimeSection,
  MetricsPageFrame,
  MetricsTimeCodeSection,
} from "@/components/metrics-streamed-sections";
import { LoadingMetricsSection } from "@/components/workspace-loading";
import { WorkspaceShellFrame } from "@/components/workspace-shell-frame";
import { requireAppSession } from "@/lib/auth";
import { isMetricsMonth } from "@/lib/metrics";
import { loadMetricSections } from "@/lib/metrics-data";
import { getCurrentMonthKey } from "@/lib/scheduling";

export const dynamic = "force-dynamic";

// Attach rejection handlers when reads start, even if the workspace shell
// hasn't finished rendering. Never turn a failed report into a zero count.
async function section<T>(title: string, result: Promise<T>, render: (props: T) => ReactNode) {
  try {
    return render(await result);
  } catch {
    console.error("Metrics section unavailable:", title);
    return <MetricsSectionError title={title} />;
  }
}

export default async function MetricsPage({
  searchParams,
}: {
  searchParams?: Promise<{ month?: string }>;
}) {
  const session = await requireAppSession(["admin", "leader"]);
  const requested = (await searchParams)?.month;
  const month = isMetricsMonth(requested) ? requested : getCurrentMonthKey("America/Edmonton");
  const scope = JSON.stringify([
    session.role, session.companyId, session.siteId, session.businessAreaId,
    session.activeSiteId, session.activeBusinessAreaId,
  ]);
  const { competencies, overtime, fatigue, timeCodes } = loadMetricSections(month, session);

  return (
    <WorkspaceShellFrame viewer={session}>
      <MetricsPageFrame key={scope} month={month}>
        <Suspense fallback={<LoadingMetricsSection showWindowToggle={false} />}>
          {section("Competencies By Team", competencies, props => <MetricsCompetenciesSection {...props} />)}
        </Suspense>
        <Suspense fallback={<LoadingMetricsSection />}>
          {section("Overtime Incurred By Team", overtime, props => <MetricsOvertimeSection {...props} />)}
        </Suspense>
        <Suspense fallback={<LoadingMetricsSection showWindowToggle={false} />}>
          {section("Fatigue Potential", fatigue, props => <MetricsFatigueSection {...props} />)}
        </Suspense>
        <Suspense fallback={<LoadingMetricsSection />}>
          {section("Shift Fragility", overtime, props => <MetricsFragilitySection {...props} />)}
        </Suspense>
        <Suspense fallback={<LoadingMetricsSection showInlineField />}>
          {section("Time Code Usage By Team", timeCodes, props => <MetricsTimeCodeSection {...props} />)}
        </Suspense>
      </MetricsPageFrame>
    </WorkspaceShellFrame>
  );
}
