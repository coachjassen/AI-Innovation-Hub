import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getListMeetingInviteesQueryKey,
  getListMeetingsQueryKey,
  getListMeetingResponsesQueryKey,
  useSendNextInitialInvitation,
  useStartInitialInvitationBatch,
} from "@workspace/api-client-react";

type Progress = { cursor: number; total: number; processed: number; sent: number; failed: number };

function key(meetingId: number) {
  return `initial-invitation-batch:${meetingId}`;
}

function load(meetingId: number): Progress | null {
  const raw = localStorage.getItem(key(meetingId));
  if (!raw) return null;
  try {
    const progress = JSON.parse(raw) as Progress;
    if (![progress.cursor, progress.total, progress.processed, progress.sent, progress.failed]
      .every((value) => Number.isSafeInteger(value) && value >= 0)) throw new Error("Invalid batch");
    return progress;
  } catch {
    localStorage.removeItem(key(meetingId));
    return null;
  }
}

export function useInitialInvitationBatch(meetingId: number) {
  const queryClient = useQueryClient();
  const startBatch = useStartInitialInvitationBatch();
  const sendNext = useSendNextInitialInvitation();
  const [progress, setProgress] = useState<Progress | null>(() => load(meetingId));
  const [feedback, setFeedback] = useState<{ sent: number; failed: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [waitingSeconds, setWaitingSeconds] = useState<number | null>(null);
  const [isSending, setIsSending] = useState(false);
  const runId = useRef(0);

  useEffect(() => {
    setProgress(load(meetingId));
    return () => { runId.current += 1; };
  }, [meetingId]);

  const save = (next: Progress | null) => {
    if (next) localStorage.setItem(key(meetingId), JSON.stringify(next));
    else localStorage.removeItem(key(meetingId));
    setProgress(next);
  };

  const run = async () => {
    if (isSending) return;
    setError(null);
    setFeedback(null);
    setIsSending(true);
    const activeRun = ++runId.current;
    let current = progress;
    try {
      if (!current) {
        const started = await startBatch.mutateAsync({ id: meetingId });
        if (activeRun !== runId.current) return;
        current = { cursor: 0, total: started.eligibleCount, processed: 0, sent: 0, failed: 0 };
        save(current);
      }
      let throttles = 0;
      while (activeRun === runId.current) {
        const step = await sendNext.mutateAsync({ id: meetingId, data: { afterAttendeeId: current.cursor } });
        if (activeRun !== runId.current) return;
        if (step.retryAfterSeconds !== null) {
          throttles++;
          if (throttles > 5) throw new Error("Microsoft Graph is still limiting sends. Wait and resume the batch later.");
          if (step.retryAfterSeconds > 600) {
            throw new Error(`Microsoft Graph requested a wait of ${Math.ceil(step.retryAfterSeconds / 60)} minutes. Resume after that delay.`);
          }
          const seconds = Math.min(600, Math.max(step.retryAfterSeconds, 30 * 2 ** (throttles - 1)));
          setWaitingSeconds(seconds);
          await new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000));
          if (activeRun !== runId.current) return;
          setWaitingSeconds(null);
          continue;
        }
        throttles = 0;
        if (step.nextCursor === null) {
          save(null);
          setFeedback({ sent: current.sent, failed: current.failed });
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: getListMeetingInviteesQueryKey(meetingId) }),
            queryClient.invalidateQueries({ queryKey: getListMeetingResponsesQueryKey(meetingId) }),
            queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey() }),
          ]);
          break;
        }
        if (step.nextCursor <= current.cursor) throw new Error("Invitation progress did not advance. The batch was paused.");
        current = {
          ...current, cursor: step.nextCursor,
          processed: current.processed + step.processed,
          sent: current.sent + step.sentCount,
          failed: current.failed + step.failures.length,
        };
        save(current);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to continue invitations. Resume this batch later.");
    } finally {
      setWaitingSeconds(null);
      setIsSending(false);
    }
  };

  return { progress, feedback, error, waitingSeconds, isSending, run };
}