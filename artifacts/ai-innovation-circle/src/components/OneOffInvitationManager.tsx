import { useState, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useUpdateMeeting,
  useRequestUploadUrl,
  useListMeetingInvitees,
  useSetMeetingInvitees,
  useStartOneOffReminderBatch,
  useSendNextOneOffReminder,
  useResendOneOffInvitation,
  useSetMeetingInviteeResponse,
  getListMeetingsQueryKey,
  getListMeetingInviteesQueryKey,
  Meeting,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import { Loader2, Paperclip, Send, RefreshCw, CheckCircle2, AlertCircle } from "lucide-react";
import { format } from "date-fns";
import { useInitialInvitationBatch } from "@/hooks/useInitialInvitationBatch";

type ReminderBatch = {
  cutoff: string;
  cursor: number;
  total: number;
  processed: number;
  sent: number;
  failed: number;
};

function batchStorageKey(meetingId: number) {
  return `one-off-reminder-batch:${meetingId}`;
}

function readReminderBatch(meetingId: number): ReminderBatch | null {
  const raw = localStorage.getItem(batchStorageKey(meetingId));
  if (!raw) return null;
  try {
    const batch = JSON.parse(raw) as ReminderBatch;
    if (
      !Number.isFinite(Date.parse(batch.cutoff))
      || !Number.isSafeInteger(batch.cursor) || batch.cursor < 0
      || !Number.isSafeInteger(batch.total) || batch.total < 0
      || !Number.isSafeInteger(batch.processed) || batch.processed < 0
      || !Number.isSafeInteger(batch.sent) || !Number.isSafeInteger(batch.failed)
    ) throw new Error("Invalid reminder batch");
    return batch;
  } catch {
    localStorage.removeItem(batchStorageKey(meetingId));
    return null;
  }
}

export function OneOffInvitationManager({ meeting, onDone }: { meeting: Meeting; onDone?: () => void }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const [body, setBody] = useState(meeting.invitationBody || "");
  const [file, setFile] = useState<File | null>(null);
  
  const updateMeeting = useUpdateMeeting();
  const requestUpload = useRequestUploadUrl();

  const handleSaveMessage = async () => {
    try {
      if (!meeting.invitationAttachmentPath && !file) {
        toast({ title: "Attachment required", description: "Please upload a file attachment for the invitation.", variant: "destructive" });
        return;
      }

      let attachmentPath = meeting.invitationAttachmentPath;
      let attachmentName = meeting.invitationAttachmentName;
      let attachmentType = meeting.invitationAttachmentContentType;

      if (file) {
        if (file.size > 15 * 1024 * 1024) {
          toast({ title: "File too large", description: "Maximum size is 15MB", variant: "destructive" });
          return;
        }
        const allowedTypes = [
          "application/pdf",
          "application/msword",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        ];
        if (!allowedTypes.includes(file.type)) {
          toast({ title: "Invalid file type", description: "Only PDF, DOC, and DOCX are allowed", variant: "destructive" });
          return;
        }

        const { uploadURL, objectPath } = await requestUpload.mutateAsync({
          data: { name: file.name, size: file.size, contentType: file.type }
        });

        const uploadRes = await fetch(uploadURL, {
          method: "PUT",
          body: file,
          headers: { "Content-Type": file.type },
        });

        if (!uploadRes.ok) {
          throw new Error("Failed to upload file");
        }

        attachmentPath = objectPath;
        attachmentName = file.name;
        attachmentType = file.type;
      }

      await updateMeeting.mutateAsync({
        id: meeting.id,
        data: {
          invitationBody: body,
          invitationAttachmentPath: attachmentPath || undefined,
          invitationAttachmentName: attachmentName || undefined,
          invitationAttachmentContentType: attachmentType || undefined,
        }
      });

      queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey() });
      toast({ title: "Message saved", description: "The invitation message and attachment were saved." });
      setFile(null);
    } catch (err: any) {
      toast({ title: "Error", description: err.message || "Failed to save message", variant: "destructive" });
    }
  };

  const { data: invitees = [], isLoading: isLoadingInvitees, isError: inviteesError } = useListMeetingInvitees(meeting.id, {
    query: { queryKey: getListMeetingInviteesQueryKey(meeting.id), staleTime: 0, refetchOnMount: "always" },
  });
  const setInvitees = useSetMeetingInvitees();
  const initialBatch = useInitialInvitationBatch(meeting.id);
  const startReminderBatch = useStartOneOffReminderBatch();
  const sendNextReminder = useSendNextOneOffReminder();
  const resendInvitation = useResendOneOffInvitation();
  const setInviteeResponse = useSetMeetingInviteeResponse();
  const [updatingResponseId, setUpdatingResponseId] = useState<number | null>(null);
  const [confirmNonresponderReminder, setConfirmNonresponderReminder] = useState(false);
  const [reminderFeedback, setReminderFeedback] = useState<{ sent: number; failed: number } | null>(null);
  const [reminderBatch, setReminderBatch] = useState<ReminderBatch | null>(() => readReminderBatch(meeting.id));
  const [isSendingBatch, setIsSendingBatch] = useState(false);
  const [waitingSeconds, setWaitingSeconds] = useState<number | null>(null);
  const runId = useRef(0);
  useEffect(() => () => { runId.current += 1; }, []);

  const saveReminderBatch = (batch: ReminderBatch | null) => {
    if (batch) localStorage.setItem(batchStorageKey(meeting.id), JSON.stringify(batch));
    else localStorage.removeItem(batchStorageKey(meeting.id));
    setReminderBatch(batch);
  };

  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  useEffect(() => {
    setSelectedIds(invitees.filter((i) => i.invited).map((i) => i.attendeeId));
  }, [invitees]);

  const handleSaveInvitees = async () => {
    try {
      await setInvitees.mutateAsync({ id: meeting.id, data: { attendeeIds: selectedIds } });
      queryClient.invalidateQueries({ queryKey: getListMeetingInviteesQueryKey(meeting.id) });
      queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey() });
      toast({ title: "Invitees saved" });
    } catch (err: any) {
      toast({ title: "Error", description: err.message || "Failed to save invitees", variant: "destructive" });
    }
  };

  const handleSendToUnsent = initialBatch.run;

  const handleResend = async (attendeeId: number) => {
    try {
      const result = await resendInvitation.mutateAsync({ id: meeting.id, attendeeId });
      queryClient.invalidateQueries({ queryKey: getListMeetingInviteesQueryKey(meeting.id) });
      if (result.sentCount === 1 && result.failures.length === 0) {
        toast({ title: "Invitation resent" });
      } else {
        toast({ title: "Invitation was not delivered", description: "Check email delivery and try again.", variant: "destructive" });
      }
    } catch (err: any) {
      toast({ title: "Error", description: err.message || "Failed to resend", variant: "destructive" });
    }
  };

  const handleRemindNonresponders = async () => {
    if (!confirmNonresponderReminder || hasUnsavedInvitees || (!reminderBatch && eligibleNonresponders === 0) || isSendingBatch) return;
    setReminderFeedback(null);
    setIsSendingBatch(true);
    const currentRun = ++runId.current;
    let batch = reminderBatch;
    try {
      if (!batch) {
        const started = await startReminderBatch.mutateAsync({ id: meeting.id });
        if (currentRun !== runId.current) return;
        batch = { cutoff: started.cutoff, cursor: 0, total: started.eligibleCount, processed: 0, sent: 0, failed: 0 };
        saveReminderBatch(batch);
      }
      let throttleAttempts = 0;
      while (currentRun === runId.current) {
        const step = await sendNextReminder.mutateAsync({
          id: meeting.id,
          data: { cutoff: batch.cutoff, afterAttendeeId: batch.cursor },
        });
        if (currentRun !== runId.current) return;
        if (step.retryAfterSeconds !== null) {
          throttleAttempts += 1;
          if (throttleAttempts > 5) throw new Error("Microsoft Graph is still limiting sends. Wait and resume this batch later.");
          if (step.retryAfterSeconds > 600) {
            throw new Error(`Microsoft Graph requested a wait of ${Math.ceil(step.retryAfterSeconds / 60)} minutes. Resume after that delay.`);
          }
          const seconds = Math.min(600, Math.max(step.retryAfterSeconds, 30 * 2 ** (throttleAttempts - 1)));
          setWaitingSeconds(seconds);
          await new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000));
          if (currentRun !== runId.current) return;
          setWaitingSeconds(null);
          continue;
        }
        throttleAttempts = 0;
        if (step.nextCursor === null) {
          saveReminderBatch(null);
          setReminderFeedback({ sent: batch.sent, failed: batch.failed });
          await queryClient.invalidateQueries({ queryKey: getListMeetingInviteesQueryKey(meeting.id) });
          queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey() });
          break;
        }
        if (step.nextCursor <= batch.cursor) throw new Error("Reminder progress did not advance. The batch has been paused.");
        batch = {
          ...batch,
          cursor: step.nextCursor,
          processed: batch.processed + step.processed,
          sent: batch.sent + step.sentCount,
          failed: batch.failed + step.failures.length,
        };
        saveReminderBatch(batch);
        if (currentRun !== runId.current) break;
      }
    } catch (err: any) {
      toast({ title: "Reminder batch paused", description: err.message || "Reopen the popup to resume.", variant: "destructive" });
    } finally {
      setConfirmNonresponderReminder(false);
      setWaitingSeconds(null);
      setIsSendingBatch(false);
    }
  };

  const handleResponseChange = async (
    attendeeId: number,
    status: "attending" | "not_attending" | "no_response",
  ) => {
    setUpdatingResponseId(attendeeId);
    try {
      const updated = await setInviteeResponse.mutateAsync({
        id: meeting.id,
        attendeeId,
        data: { status },
      });
      queryClient.setQueryData(
        getListMeetingInviteesQueryKey(meeting.id),
        invitees.map((invitee) => invitee.attendeeId === attendeeId ? updated : invitee),
      );
      queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey() });
      toast({ title: "RSVP updated" });
    } catch (err: any) {
      toast({ title: "Error", description: err.message || "Failed to update RSVP", variant: "destructive" });
    } finally {
      setUpdatingResponseId(null);
    }
  };

  const hasUnsavedInvitees = (() => {
    const original = invitees.filter(i => i.invited).map(i => i.attendeeId).sort().join(',');
    const current = [...selectedIds].sort().join(',');
    return original !== current;
  })();

  const unsentCount = invitees.filter(i => i.invited && !i.invitationSentAt).length;
  const eligibleNonresponders = invitees.filter(i =>
    i.invited && i.invitationSentAt && new Date(i.invitationSentAt).getTime() < Date.now() - 24 * 60 * 60 * 1000
    && i.responseStatus === "no_response",
  ).length;
  const recentlySentNonresponders = invitees.filter(i =>
    i.invited && i.invitationSentAt && new Date(i.invitationSentAt).getTime() >= Date.now() - 24 * 60 * 60 * 1000
    && i.responseStatus === "no_response",
  ).length;

  return (
    <div className="space-y-8">
      {/* Message Section */}
      <div className="space-y-4 rounded-md border p-4 bg-muted/20">
        <h3 className="text-sm font-semibold">1. Invitation Message</h3>
        <div className="space-y-2">
          <Label>Message Body</Label>
          <Textarea 
            value={body} 
            onChange={(e) => setBody(e.target.value)} 
            placeholder="Write the invitation details here..."
            className="min-h-[100px]"
          />
        </div>
        <div className="space-y-2">
          <Label>Attachment (PDF, DOC, DOCX up to 15MB)</Label>
          {meeting.invitationAttachmentName && !file && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground bg-muted p-2 rounded-md">
              <Paperclip className="h-4 w-4" />
              <span>Current: {meeting.invitationAttachmentName}</span>
            </div>
          )}
          <Input 
            type="file" 
            accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            onChange={(e) => setFile(e.target.files?.[0] || null)}
          />
        </div>
        <Button 
          onClick={handleSaveMessage} 
          disabled={updateMeeting.isPending || requestUpload.isPending || initialBatch.isSending || isSendingBatch}
        >
          {updateMeeting.isPending || requestUpload.isPending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
          Save Message & Attachment
        </Button>
      </div>

      {/* Invitees Section */}
      <div className="space-y-4 rounded-md border p-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">2. Select Invitees & Send</h3>
          <div className="space-x-2">
            {hasUnsavedInvitees && (
              <Button size="sm" variant="secondary" onClick={handleSaveInvitees} disabled={setInvitees.isPending || isSendingBatch || initialBatch.isSending}>
                {setInvitees.isPending ? "Saving..." : "Save Selection"}
              </Button>
            )}
            <Button size="sm" onClick={handleSendToUnsent} disabled={initialBatch.isSending || isSendingBatch || (!initialBatch.progress && unsentCount === 0) || hasUnsavedInvitees}>
              {initialBatch.isSending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Send className="h-4 w-4 mr-2" />}
              {initialBatch.progress ? "Resume invitation batch" : `Send to ${unsentCount} Unsent`}
            </Button>
          </div>
        </div>
        {initialBatch.progress && (
          <p role="status" className="text-sm">
            Invitation batch: {initialBatch.progress.processed} of {initialBatch.progress.total} checked; {initialBatch.progress.sent} sent; {initialBatch.progress.failed} failed.
            {initialBatch.waitingSeconds !== null ? ` Graph asked us to wait ${initialBatch.waitingSeconds} seconds.` : " Reopen this popup in the same browser to resume if interrupted."}
          </p>
        )}
        {initialBatch.feedback && <p role="status" className="text-sm">{initialBatch.feedback.sent} invitations sent; {initialBatch.feedback.failed} failed.</p>}
        {initialBatch.error && <p role="alert" className="text-sm text-destructive">{initialBatch.error}</p>}

        {isLoadingInvitees ? (
          <div className="h-20 flex items-center justify-center text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin" /></div>
        ) : (
          <div className="max-h-[300px] overflow-y-auto divide-y border rounded-md">
            {invitees.length === 0 ? (
              <p className="p-4 text-sm text-center text-muted-foreground">No members in this Hub.</p>
            ) : (
              invitees.map((invitee) => {
                const isSelected = selectedIds.includes(invitee.attendeeId);
                const hasProtectedHistory = Boolean(invitee.invitationSentAt)
                  || invitee.responseStatus !== "no_response";
                return (
                  <div key={invitee.attendeeId} className="flex items-center justify-between p-3 hover:bg-muted/50">
                    <label
                      htmlFor={`invitee-${invitee.attendeeId}`}
                      className={`flex items-center gap-3 flex-1 min-w-0 ${hasProtectedHistory ? "cursor-not-allowed" : "cursor-pointer"}`}
                      title={hasProtectedHistory ? "Sent invitations and recorded RSVPs are kept for audit history." : undefined}
                    >
                      <Checkbox
                        id={`invitee-${invitee.attendeeId}`}
                        checked={isSelected}
                        disabled={hasProtectedHistory || isSendingBatch || initialBatch.isSending}
                        onCheckedChange={(c) => {
                          setSelectedIds(curr => c ? [...curr, invitee.attendeeId] : curr.filter(id => id !== invitee.attendeeId));
                        }}
                      />
                      <div className="truncate">
                        <p className="text-sm font-medium truncate">{invitee.attendeeName}</p>
                        <p className="text-xs text-muted-foreground truncate">{invitee.attendeeEmail}</p>
                      </div>
                    </label>
                    <div className="flex items-center gap-4 pl-4">
                      {invitee.invited && (
                        <div className="flex flex-col gap-1">
                          <Label htmlFor={`response-${invitee.attendeeId}`} className="text-[11px] text-muted-foreground">
                            RSVP
                          </Label>
                          <select
                            id={`response-${invitee.attendeeId}`}
                            value={invitee.responseStatus}
                            onChange={(event) => handleResponseChange(
                              invitee.attendeeId,
                              event.target.value as "attending" | "not_attending" | "no_response",
                            )}
                            disabled={updatingResponseId === invitee.attendeeId || isSendingBatch || initialBatch.isSending}
                            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                            aria-label={`RSVP status for ${invitee.attendeeName}`}
                          >
                            <option value="no_response">No response</option>
                            <option value="attending">Attending</option>
                            <option value="not_attending">Not attending</option>
                          </select>
                        </div>
                      )}
                      {invitee.invited && invitee.invitationSentAt ? (
                        <div className="flex flex-col items-end gap-1">
                          <span className="inline-flex items-center text-xs text-green-700 font-medium">
                            <CheckCircle2 className="h-3 w-3 mr-1" /> Sent {format(new Date(invitee.invitationSentAt), "MMM d")}
                          </span>
                          <Button size="sm" variant="ghost" className="h-6 text-xs px-2" onClick={() => handleResend(invitee.attendeeId)} disabled={resendInvitation.isPending || isSendingBatch || initialBatch.isSending}>
                            <RefreshCw className="h-3 w-3 mr-1" /> Send reminder
                          </Button>
                        </div>
                      ) : invitee.invited ? (
                        <span className="inline-flex items-center text-xs text-amber-600 font-medium">
                          <AlertCircle className="h-3 w-3 mr-1" /> Unsent
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
      <div className="space-y-3 rounded-md border p-4">
        <h3 className="text-sm font-semibold">3. Remind people who have not responded</h3>
        <p className="text-sm text-muted-foreground">
          {inviteesError
            ? "Unable to load invitees. Reopen this popup to try again."
            : isLoadingInvitees
            ? "Checking eligible invitees…"
            : eligibleNonresponders === 0
            ? "No previously emailed invitees are ready for a reminder. Use Send to Unsent for people who have never received an invitation."
            : `${eligibleNonresponders} previously emailed invitee${eligibleNonresponders === 1 ? "" : "s"} with No response can be reminded. Attending and Not attending are excluded.`}
        </p>
        {recentlySentNonresponders > 0 && (
          <p className="text-xs text-muted-foreground">
            {recentlySentNonresponders} already emailed in the past 24 hours will be skipped, so a partial batch can be retried safely.
          </p>
        )}
        {reminderBatch && (
          <p role="status" className="text-sm">
            Batch in progress: {reminderBatch.processed} of {reminderBatch.total} checked; {reminderBatch.sent} sent; {reminderBatch.failed} failed.
            {waitingSeconds !== null ? ` Microsoft Graph asked us to wait ${waitingSeconds} seconds before retrying.` : " If interrupted, reopen this popup in the same browser to resume without re-emailing successful recipients."}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <Checkbox
              id={`confirm-nonresponder-reminder-${meeting.id}`}
              checked={confirmNonresponderReminder}
              onCheckedChange={(checked) => setConfirmNonresponderReminder(checked === true)}
              disabled={inviteesError || isLoadingInvitees || (!reminderBatch && eligibleNonresponders === 0) || isSendingBatch || initialBatch.isSending}
            />
            <Label htmlFor={`confirm-nonresponder-reminder-${meeting.id}`} className="text-sm">
              Resend only to invitees with No response
            </Label>
          </div>
          <Button
            type="button"
            variant="outline"
            onClick={handleRemindNonresponders}
            disabled={!confirmNonresponderReminder || (!reminderBatch && eligibleNonresponders === 0) || hasUnsavedInvitees || inviteesError || isLoadingInvitees || isSendingBatch || initialBatch.isSending || resendInvitation.isPending || updatingResponseId !== null}
          >
            {isSendingBatch ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
            {reminderBatch ? "Resume paced reminder batch" : `Resend to ${eligibleNonresponders} No response`}
          </Button>
        </div>
        {hasUnsavedInvitees && <p className="text-xs text-muted-foreground">Save the invitee selection before sending reminders.</p>}
        {reminderFeedback && (
          <p role="status" className={`text-sm ${reminderFeedback.failed ? "text-destructive" : "text-green-700"}`}>
            {reminderFeedback.sent} reminder{reminderFeedback.sent === 1 ? "" : "s"} sent; {reminderFeedback.failed} failed. {reminderFeedback.failed ? "Failed deliveries can be retried." : ""}
          </p>
        )}
      </div>
    </div>
  );
}
