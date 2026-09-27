import { useEffect, useRef, useState } from "react";
import {
  useStartPreMeetingReminderBatch,
  useNextPreMeetingReminderBatch,
  useStartPostMeetingSurveyBatch,
  useNextPostMeetingSurveyBatch,
  useSkipUnconfirmedAdminEmailBatchRecipients,
  type AdminEmailBatchProgress,
} from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Mail, Bell, ClipboardList, CheckCircle2, AlertCircle, CircleDot } from "lucide-react";
import { useActiveCircle } from "@/contexts/CircleContext";

type BatchKind = "reminder" | "survey";
type SavedBatch = {
  circleId: number;
  idempotencyKey: string;
  progress: AdminEmailBatchProgress | null;
};

function storageKey(kind: BatchKind, circleId: number) {
  return `admin-email-batch:${kind}:${circleId}`;
}

function readSavedBatch(kind: BatchKind, circleId: number): SavedBatch | null {
  try {
    const stored = localStorage.getItem(storageKey(kind, circleId));
    if (!stored) return null;
    const batch = JSON.parse(stored) as SavedBatch;
    if (
      batch.circleId !== circleId
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(batch.idempotencyKey)
      || (batch.progress !== null && !batch.progress?.campaignId)
    ) return null;
    return batch;
  } catch {
    return null;
  }
}

function StatusMessage({ ok, message }: { ok: boolean; message: string }) {
  return (
    <div className={`flex items-center gap-2 text-sm p-3 rounded-md ${ok ? "bg-green-50 text-green-700" : "bg-red-50 text-red-700"}`}>
      {ok ? <CheckCircle2 className="h-4 w-4 flex-shrink-0" /> : <AlertCircle className="h-4 w-4 flex-shrink-0" />}
      <span>{message}</span>
    </div>
  );
}

function BatchProgress({ progress }: { progress: AdminEmailBatchProgress }) {
  const processed = progress.sent + progress.suppressed + progress.failed + progress.skipped;
  const percent = progress.total ? Math.round((processed / progress.total) * 100) : 100;
  return (
    <div className="space-y-2 rounded-md border p-3" aria-live="polite">
      <div className="flex justify-between gap-4 text-sm">
        <span>{progress.complete ? "Batch complete" : `Processed ${processed} of ${progress.total}`}</span>
        <span>{percent}%</span>
      </div>
      <Progress value={percent} />
      <p className="text-xs text-muted-foreground">
        {progress.sent} sent · {progress.suppressed} suppressed · {progress.failed} failed · {progress.skipped} skipped · {progress.unconfirmed} unconfirmed
      </p>
      {progress.unconfirmed > 0 && (
        <p className="text-sm font-medium text-amber-800">
          These deliveries are unconfirmed. Explicitly skip them to continue this campaign; they will not be retried automatically.
        </p>
      )}
    </div>
  );
}

export default function AdminEmail() {
  const { activeCircle, activeCircleId } = useActiveCircle();
  const [reminderBatch, setReminderBatch] = useState<SavedBatch | null>(null);
  const [surveyBatch, setSurveyBatch] = useState<SavedBatch | null>(null);
  const [reminderMessage, setReminderMessage] = useState<{ ok: boolean; msg: string } | null>(null);
  const [surveyMessage, setSurveyMessage] = useState<{ ok: boolean; msg: string } | null>(null);
  const [running, setRunning] = useState<BatchKind | null>(null);
  const runSequence = useRef(0);
  const runningRef = useRef(false);
  const activeCircleIdRef = useRef(activeCircleId);
  activeCircleIdRef.current = activeCircleId;

  const startReminder = useStartPreMeetingReminderBatch();
  const nextReminder = useNextPreMeetingReminderBatch();
  const startSurvey = useStartPostMeetingSurveyBatch();
  const nextSurvey = useNextPostMeetingSurveyBatch();
  const skipUnconfirmed = useSkipUnconfirmedAdminEmailBatchRecipients();

  useEffect(() => {
    runSequence.current += 1;
    runningRef.current = false;
    setRunning(null);
    if (!activeCircleId) {
      setReminderBatch(null);
      setSurveyBatch(null);
    } else {
      setReminderBatch(readSavedBatch("reminder", activeCircleId));
      setSurveyBatch(readSavedBatch("survey", activeCircleId));
    }
    return () => {
      runSequence.current += 1;
      runningRef.current = false;
    };
  }, [activeCircleId]);

  const saveBatch = (kind: BatchKind, batch: SavedBatch, updateState: boolean): boolean => {
    try {
      // Write the idempotency key before any network request, including the
      // initial start call, so a lost response can be resumed safely.
      localStorage.setItem(storageKey(kind, batch.circleId), JSON.stringify(batch));
    } catch {
      return false;
    }
    if (!updateState) return true;
    if (kind === "reminder") setReminderBatch(batch);
    else setSurveyBatch(batch);
    return true;
  };

  const runBatch = async (kind: BatchKind, skipAmbiguous = false) => {
    const circleId = activeCircleId;
    if (!circleId || runningRef.current) return;
    if (
      skipAmbiguous
      && !window.confirm(
        "Skip all currently unconfirmed recipients in this campaign? They will be marked skipped (not delivered or failed), will never be retried, and remaining pending recipients will continue under this campaign.",
      )
    ) return;
    const saved = readSavedBatch(kind, circleId);
    if (skipAmbiguous && (!saved?.progress || saved.progress.unconfirmed === 0)) return;
    const runId = ++runSequence.current;
    const isCurrentRun = () =>
      runSequence.current === runId && activeCircleIdRef.current === circleId;
    runningRef.current = true;
    setRunning(kind);
    const setMessage = kind === "reminder" ? setReminderMessage : setSurveyMessage;
    setMessage(null);
    const idempotencyKey = saved && (!saved.progress || !saved.progress.complete)
      ? saved.idempotencyKey
      : crypto.randomUUID();
    const initialBatch: SavedBatch = {
      circleId,
      idempotencyKey,
      progress: saved && idempotencyKey === saved.idempotencyKey ? saved.progress : null,
    };
    if (!saveBatch(kind, initialBatch, isCurrentRun())) {
      if (isCurrentRun()) {
        setMessage({
          ok: false,
          msg: "Browser storage is unavailable. Enable local storage before starting so this batch can resume safely.",
        });
        runningRef.current = false;
        setRunning(null);
      }
      return;
    }
    try {
      let progress = skipAmbiguous
        ? await skipUnconfirmed.mutateAsync({ data: { campaignId: saved!.progress!.campaignId } })
        : kind === "reminder"
          ? await startReminder.mutateAsync({ data: { circleId, idempotencyKey } })
          : await startSurvey.mutateAsync({ data: { circleId, idempotencyKey } });
      saveBatch(kind, { ...initialBatch, progress }, isCurrentRun());
      if (!isCurrentRun()) return;

      while (!progress.complete && progress.retryAfterSeconds === null && progress.unconfirmed === 0) {
        if (!isCurrentRun()) return;
        progress = kind === "reminder"
          ? await nextReminder.mutateAsync({ data: { campaignId: progress.campaignId, cursor: progress.cursor } })
          : await nextSurvey.mutateAsync({ data: { campaignId: progress.campaignId, cursor: progress.cursor } });
        saveBatch(kind, { circleId, idempotencyKey, progress }, isCurrentRun());
        if (!isCurrentRun()) return;
        if (progress.retryAfterSeconds !== null) {
          setMessage({
            ok: false,
            msg: `Microsoft Graph asked us to pause for ${progress.retryAfterSeconds} seconds. Resume manually when ready; no recipient was skipped.`,
          });
          break;
        }
      }

      if (progress.complete && isCurrentRun()) {
        setMessage({
          ok: true,
          msg: `Batch complete: ${progress.sent} sent, ${progress.suppressed} suppressed, ${progress.failed} failed, ${progress.skipped} skipped.`,
        });
      } else if (progress.unconfirmed > 0 && isCurrentRun()) {
        const deliveryNoun = progress.unconfirmed === 1 ? "delivery is" : "deliveries are";
        setMessage({
          ok: false,
          msg: `${progress.unconfirmed} recipient ${deliveryNoun} unconfirmed. Verify delivery before starting a fresh campaign; these recipients will not be retried.`,
        });
      }
    } catch (error) {
      if (!isCurrentRun()) return;
      const message = error instanceof Error ? error.message : "Batch could not continue. Resume to safely check progress.";
      setMessage({ ok: false, msg: `${message} You can resume this batch safely.` });
    } finally {
      if (isCurrentRun()) {
        runningRef.current = false;
        setRunning(null);
      }
    }
  };

  const circleId = activeCircleId;
  const reminderIsPending = reminderBatch?.circleId === circleId && (!reminderBatch.progress || !reminderBatch.progress.complete);
  const surveyIsPending = surveyBatch?.circleId === circleId && (!surveyBatch.progress || !surveyBatch.progress.complete);
  const reminderHasUnconfirmed = reminderBatch?.circleId === circleId
    && (reminderBatch.progress?.unconfirmed ?? 0) > 0;
  const surveyHasUnconfirmed = surveyBatch?.circleId === circleId
    && (surveyBatch.progress?.unconfirmed ?? 0) > 0;

  return (
    <div className="p-8 max-w-4xl mx-auto space-y-8">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Email Triggers</h1>
        <p className="text-muted-foreground mt-2">
          Send batch emails to hub attendees. Emails are sent in small resumable batches; when SMTP is not configured, recipients are suppressed gracefully.
        </p>
      </div>

      <div className="flex items-center gap-2 text-sm text-muted-foreground rounded-md border bg-muted/40 px-3 py-2 w-fit">
        <CircleDot className="h-4 w-4 text-primary" />
        <span>
          Sending to <strong className="text-foreground">{activeCircle?.name ?? "—"}</strong>. Switch hubs from the sidebar.
        </span>
      </div>

      <div className="grid gap-6 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Bell className="h-5 w-5 text-blue-500" />
              Meeting Reminder
            </CardTitle>
            <CardDescription>
              Sends each attendee a reminder with their open goals and the next meeting date.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Button
              onClick={() => void runBatch("reminder", reminderHasUnconfirmed)}
              disabled={running !== null || !circleId}
              className="w-full"
            >
              <Mail className="mr-2 h-4 w-4" />
              {running === "reminder"
                ? "Sending batch..."
                : reminderHasUnconfirmed
                  ? "Skip Unconfirmed & Continue"
                  : reminderIsPending
                    ? "Resume Reminder Batch"
                    : "Send Reminder"}
            </Button>
            {reminderBatch?.circleId === circleId && reminderBatch.progress && <BatchProgress progress={reminderBatch.progress} />}
            {reminderMessage && <StatusMessage ok={reminderMessage.ok} message={reminderMessage.msg} />}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ClipboardList className="h-5 w-5 text-purple-500" />
              Post-Meeting Survey
            </CardTitle>
            <CardDescription>
              Sends each attendee a feedback form after a meeting has concluded.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Button
              onClick={() => void runBatch("survey", surveyHasUnconfirmed)}
              disabled={running !== null || !circleId}
              variant="secondary"
              className="w-full"
            >
              <Mail className="mr-2 h-4 w-4" />
              {running === "survey"
                ? "Sending batch..."
                : surveyHasUnconfirmed
                  ? "Skip Unconfirmed & Continue"
                  : surveyIsPending
                    ? "Resume Survey Batch"
                    : "Send Survey"}
            </Button>
            {surveyBatch?.circleId === circleId && surveyBatch.progress && <BatchProgress progress={surveyBatch.progress} />}
            {surveyMessage && <StatusMessage ok={surveyMessage.ok} message={surveyMessage.msg} />}
          </CardContent>
        </Card>
      </div>

      <Card className="border-amber-200 bg-amber-50">
        <CardContent className="p-4">
          <p className="text-sm text-amber-800">
            <strong>Email delivery:</strong> Configure Microsoft Graph application permissions with <code className="bg-amber-100 px-1 rounded">EMAIL_PROVIDER=graph</code>, the Graph tenant/application settings, and <code className="bg-amber-100 px-1 rounded">GRAPH_SENDER_EMAIL</code>. SMTP remains supported as an alternative.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}