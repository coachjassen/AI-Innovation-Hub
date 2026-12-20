import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Compass,
  type LucideIcon,
} from "lucide-react";

export interface WorkflowStep {
  id: string;
  title: string;
  description: string;
  statusText: string;
  completed: boolean;
  actionLabel: string;
  href: string;
  icon: LucideIcon;
  manualToggleable?: boolean;
}

interface HubWorkflowGuideProps {
  hubId: number;
  hubName: string;
  hubTypeLabel: string;
  steps: WorkflowStep[];
  isLoading?: boolean;
}

function getStorageKey(hubId: number, suffix: string) {
  return `hub-workflow-guide:${hubId}:${suffix}`;
}

function readBooleanPreference(key: string): boolean | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return null;
  } catch {
    return null;
  }
}

function readManualSteps(hubId: number): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(getStorageKey(hubId, "manual-steps"));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

export function HubWorkflowGuide({
  hubId,
  hubName,
  hubTypeLabel,
  steps,
  isLoading = false,
}: HubWorkflowGuideProps) {
  const [manualSteps, setManualSteps] = useState<Record<string, boolean>>(() => readManualSteps(hubId));
  const [collapsedOverride, setCollapsedOverride] = useState<boolean | null>(() =>
    readBooleanPreference(getStorageKey(hubId, "collapsed")),
  );

  useEffect(() => {
    setManualSteps(readManualSteps(hubId));
    setCollapsedOverride(readBooleanPreference(getStorageKey(hubId, "collapsed")));
  }, [hubId]);

  const resolvedSteps = steps.map((step) => ({
    ...step,
    completed: step.completed || Boolean(step.manualToggleable && manualSteps[step.id]),
  }));

  const completedCount = resolvedSteps.filter((step) => step.completed).length;
  const totalCount = resolvedSteps.length;
  const allCompleted = totalCount > 0 && completedCount === totalCount;
  const progressPercent = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
  const currentStepIndex = resolvedSteps.findIndex((step) => !step.completed);

  const isCollapsed = collapsedOverride !== null ? collapsedOverride : allCompleted;

  const toggleCollapsed = () => {
    const next = !isCollapsed;
    setCollapsedOverride(next);
    try {
      window.localStorage.setItem(getStorageKey(hubId, "collapsed"), String(next));
    } catch {
      // Ignore storage failures in restricted browsing contexts.
    }
  };

  const toggleManualStep = (stepId: string) => {
    setManualSteps((prev) => {
      const next = { ...prev, [stepId]: !prev[stepId] };
      try {
        window.localStorage.setItem(getStorageKey(hubId, "manual-steps"), JSON.stringify(next));
      } catch {
        // Ignore storage failures in restricted browsing contexts.
      }
      return next;
    });
  };

  if (isLoading) {
    return (
      <Card className="border-primary/20 shadow-sm">
        <CardHeader className="pb-4">
          <div className="h-5 w-52 bg-muted animate-pulse rounded" />
          <div className="h-4 w-80 bg-muted animate-pulse rounded mt-2" />
        </CardHeader>
        <CardContent className="space-y-3">
          {[1, 2, 3].map((item) => (
            <div key={item} className="h-16 bg-muted animate-pulse rounded-lg" />
          ))}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card
      className="border-primary/20 bg-gradient-to-br from-primary/[0.03] via-background to-background shadow-sm overflow-hidden"
      data-testid="card-hub-workflow-guide"
    >
      <CardHeader className="pb-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Compass className="h-4 w-4" />
              </span>
              <CardTitle className="text-lg">Hub Setup Workflow</CardTitle>
              <Badge variant={allCompleted ? "secondary" : "default"} className="text-xs">
                {allCompleted ? "Setup complete" : `${completedCount} of ${totalCount} complete`}
              </Badge>
              <Badge variant="outline" className="text-xs font-normal text-muted-foreground">
                {hubTypeLabel}
              </Badge>
            </div>
            <CardDescription>
              {allCompleted
                ? `All core workflow steps for ${hubName} are underway. Revisit any step below at any time.`
                : `Follow these steps to get ${hubName} ready and running smoothly.`}
            </CardDescription>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={toggleCollapsed}
            className="self-start sm:self-center text-muted-foreground hover:text-foreground shrink-0"
            data-testid="button-toggle-workflow-guide"
          >
            {isCollapsed ? (
              <>
                Show steps <ChevronDown className="ml-1.5 h-4 w-4" />
              </>
            ) : (
              <>
                Hide steps <ChevronUp className="ml-1.5 h-4 w-4" />
              </>
            )}
          </Button>
        </div>

        <div className="mt-3 flex items-center gap-3">
          <div className="h-2 flex-1 rounded-full bg-muted overflow-hidden">
            <div
              className="h-full rounded-full bg-primary transition-all duration-300"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
          <span className="text-xs font-medium text-muted-foreground tabular-nums">{progressPercent}%</span>
        </div>
      </CardHeader>

      {!isCollapsed && (
        <CardContent className="pt-0 space-y-2.5">
          {resolvedSteps.map((step, index) => {
            const isCurrent = index === currentStepIndex;
            const StepIcon = step.icon;

            return (
              <div
                key={step.id}
                data-testid={`workflow-step-${step.id}`}
                className={`flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-xl border p-4 transition-colors ${
                  isCurrent
                    ? "border-primary/40 bg-primary/[0.05] shadow-xs"
                    : step.completed
                      ? "border-border/70 bg-muted/20"
                      : "border-border/80 bg-card hover:bg-muted/20"
                }`}
              >
                <div className="flex items-start gap-3.5 min-w-0">
                  <div
                    className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${
                      step.completed
                        ? "bg-green-100 text-green-700 dark:bg-green-950/60 dark:text-green-400"
                        : isCurrent
                          ? "bg-primary text-primary-foreground"
                          : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {step.completed ? <Check className="h-4 w-4" /> : index + 1}
                  </div>

                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StepIcon className={`h-4 w-4 shrink-0 ${step.completed ? "text-green-600" : isCurrent ? "text-primary" : "text-muted-foreground"}`} />
                      <h3 className={`text-sm font-semibold ${step.completed ? "text-muted-foreground" : "text-foreground"}`}>
                        {step.title}
                      </h3>
                      {isCurrent && (
                        <Badge className="text-[11px] px-2 py-0 h-5">Next step</Badge>
                      )}
                      {step.completed && (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-green-700 dark:text-green-400">
                          <CheckCircle2 className="h-3.5 w-3.5" /> Done
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-muted-foreground">{step.description}</p>
                    <p className="text-xs font-medium text-foreground/75">{step.statusText}</p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0 sm:pl-2">
                  {step.manualToggleable && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => toggleManualStep(step.id)}
                      className="text-xs text-muted-foreground hover:text-foreground"
                    >
                      {step.completed ? "Mark incomplete" : "Mark done"}
                    </Button>
                  )}
                  <Button
                    asChild
                    size="sm"
                    variant={isCurrent ? "default" : step.completed ? "ghost" : "outline"}
                  >
                    <Link href={step.href}>
                      {step.actionLabel}
                      <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
                    </Link>
                  </Button>
                </div>
              </div>
            );
          })}
        </CardContent>
      )}
    </Card>
  );
}
