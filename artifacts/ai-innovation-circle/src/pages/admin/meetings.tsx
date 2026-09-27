import { useEffect, useState } from "react";
import {
  useListMeetings,
  useCreateMeeting,
  useUpdateMeeting,
  useDeleteMeeting,
  useListMeetingInvitees,
  useSetMeetingInvitees,
  useSetMeetingInviteeResponse,
  useResendRecurringInvitation,
  useListMeetingResponses,
  getListMeetingsQueryKey,
  getListMeetingInviteesQueryKey,
  getListMeetingResponsesQueryKey,
  getListAttendeesQueryKey,
  getListHubRegistrationsQueryKey,
} from "@workspace/api-client-react";
import { useActiveCircle } from "@/contexts/CircleContext";
import { useQueryClient } from "@tanstack/react-query";
import { useInitialInvitationBatch } from "@/hooks/useInitialInvitationBatch";
import { format } from "date-fns";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger, DialogFooter } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Checkbox } from "@/components/ui/checkbox";
import { Calendar, Plus, MoreHorizontal, Trash2, FileText, ChevronDown, Check, X, Clock, Users, ListChecks, UserRoundPlus, Mail, Sparkles, Send, RefreshCw } from "lucide-react";
import { AgendaManager } from "@/components/AgendaManager";
import { OneOffInvitationManager } from "@/components/OneOffInvitationManager";

const MEETING_TIME_OPTIONS = Array.from({ length: 96 }, (_, index) => {
  const hour = Math.floor(index / 4);
  const minute = (index % 4) * 15;
  const value = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  const label = new Intl.DateTimeFormat("en-NZ", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "UTC",
  }).format(new Date(Date.UTC(2026, 0, 1, hour, minute)));
  return { value, label };
});

function nearestMeetingTime(value: string): string {
  const [hour, minute] = value.split(":").map(Number);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return "09:00";
  const totalMinutes = Math.min((hour * 60) + minute, (23 * 60) + 59);
  const rounded = Math.floor(totalMinutes / 15) * 15;
  return `${String(Math.floor(rounded / 60)).padStart(2, "0")}:${String(rounded % 60).padStart(2, "0")}`;
}

function meetingDateParts(value: string): { date: string; time: string } {
  const naive = value.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/);
  if (naive && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    return { date: naive[1], time: nearestMeetingTime(naive[2] ?? "09:00") };
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return { date: "", time: "09:00" };
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Pacific/Auckland",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(parsed);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    time: nearestMeetingTime(`${get("hour")}:${get("minute")}`),
  };
}

function MeetingTimeSelect({ name, defaultValue = "09:00" }: {
  name: string;
  defaultValue?: string;
}) {
  return (
    <select
      name={name}
      defaultValue={defaultValue}
      required
      className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      {MEETING_TIME_OPTIONS.map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  );
}

export default function AdminMeetings() {
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [scheduleMeeting, setScheduleMeeting] = useState<{
    id: number;
    date: string;
    durationMinutes: number;
  } | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [agendaMeeting, setAgendaMeeting] = useState<{ id: number; date: string } | null>(null);
  const [rosterMeeting, setRosterMeeting] = useState<{ id: number; date: string } | null>(null);
  const [inviteeMeeting, setInviteeMeeting] = useState<{ id: number; date: string } | null>(null);
  const [invitationMeeting, setInvitationMeeting] = useState<{ id: number; date: string } | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const { activeCircleId, activeCircle } = useActiveCircle();
  const params = activeCircleId !== null ? { circleId: activeCircleId } : undefined;
  const { data: meetings = [], isLoading } = useListMeetings(params, {
    query: { enabled: activeCircleId !== null, queryKey: getListMeetingsQueryKey(params) },
  });
  const createMeeting = useCreateMeeting();
  const updateMeeting = useUpdateMeeting();
  const deleteMeeting = useDeleteMeeting();

  const sorted = [...meetings].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  const now = new Date();
  const upcoming = sorted.filter((m) => new Date(m.date) > now);
  const past = sorted.filter((m) => new Date(m.date) <= now);
  const isOneOffHub = activeCircle?.cadence === "one-off";
  const itemLabel = isOneOffHub ? "one-off event" : "meeting";
  const meetingSaveFailure = "Unable to save this meeting. Please try again, or contact an administrator if the problem continues.";

  const handleCreate = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (activeCircleId === null) return;
    const fd = new FormData(e.currentTarget);
    setCreateError(null);
    createMeeting.mutate(
      {
        data: {
          circleId: activeCircleId,
          date: `${fd.get("meetingDate")}T${fd.get("meetingTime")}`,
          durationMinutes: Number(fd.get("durationMinutes")),
          notes: (fd.get("notes") as string) || undefined,
          keyInsight: (fd.get("keyInsight") as string) || undefined,
        },
      },
      {
        onSuccess: (meeting) => {
          queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey() });

          if (activeCircle?.cadence !== 'one-off') {
            queryClient.invalidateQueries({ queryKey: getListAttendeesQueryKey() });
            queryClient.invalidateQueries({ queryKey: getListHubRegistrationsQueryKey(activeCircleId!) });
          }

          setIsCreateOpen(false);
          if (activeCircle?.cadence === 'one-off') {
            setInvitationMeeting({ id: meeting.id, date: meeting.date });
          } else {
            setInviteeMeeting({ id: meeting.id, date: meeting.date });
          }
        },
        onError: (error) => {
          const message = error.message || "";
          setCreateError(message.startsWith("HTTP 500") ? meetingSaveFailure : message || meetingSaveFailure);
        },
      }
    );
  };

  const handleDelete = (id: number) => {
    if (!confirm("Delete this meeting?")) return;
    deleteMeeting.mutate({ id }, {
      onSuccess: () => queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey() }),
    });
  };

  const handleScheduleUpdate = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!scheduleMeeting) return;
    const fd = new FormData(e.currentTarget);
    updateMeeting.mutate(
      {
        id: scheduleMeeting.id,
        data: {
          date: `${fd.get("meetingDate")}T${fd.get("meetingTime")}`,
          durationMinutes: Number(fd.get("durationMinutes")),
        },
      },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey() });
          setScheduleMeeting(null);
        },
      },
    );
  };

  const MeetingRow = ({ m }: { m: (typeof meetings)[0] }) => {
    const isOpen = expandedId === m.id;
    const attending = m.attendingCount ?? 0;
    const declined = m.notAttendingCount ?? 0;
    const invited = m.totalInvited ?? 0;
    const noResponse = Math.max(invited - attending - declined, 0);
    return (
      <Card>
        <CardContent className="p-5">
          <div className="flex items-start justify-between">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Calendar className="h-4 w-4 text-muted-foreground" />
                {format(new Date(m.date), "MMMM d, yyyy")}
                <span className="text-muted-foreground">
                  · {format(new Date(m.date), "h:mm a")} · {m.durationMinutes} min
                </span>
              </div>
              {m.keyInsight && (
                <p className="text-sm text-muted-foreground ml-6 italic">"{m.keyInsight}"</p>
              )}
              <div className="flex flex-wrap items-center gap-3 ml-6 pt-1 text-xs">
                <span className="inline-flex items-center gap-1 text-green-700">
                  <Check className="h-3.5 w-3.5" /> {attending} attending
                </span>
                <span className="inline-flex items-center gap-1 text-gray-500">
                  <X className="h-3.5 w-3.5" /> {declined} declined
                </span>
                <span className="inline-flex items-center gap-1 text-amber-600">
                  <Clock className="h-3.5 w-3.5" /> {noResponse} no response
                </span>
                <span className="inline-flex items-center gap-1 text-muted-foreground">
                  <UserRoundPlus className="h-3.5 w-3.5" /> {invited} invited
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={() => setRosterMeeting({ id: m.id, date: m.date })}>
                <Users className="h-4 w-4 mr-1" />
                RSVPs
              </Button>
              {isOneOffHub ? (
                <Button variant="ghost" size="sm" onClick={() => setInvitationMeeting({ id: m.id, date: m.date })}>
                  <Mail className="h-4 w-4 mr-1" />
                  Invitation & RSVP
                </Button>
              ) : (
                <>
                  <Button variant="ghost" size="sm" onClick={() => setInviteeMeeting({ id: m.id, date: m.date })}>
                    <UserRoundPlus className="h-4 w-4 mr-1" />
                    Invitees
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setAgendaMeeting({ id: m.id, date: m.date })}>
                    <ListChecks className="h-4 w-4 mr-1" />
                    Agenda
                  </Button>
                </>
              )}
              {m.notes && (
                <Button variant="ghost" size="sm" onClick={() => setExpandedId(isOpen ? null : m.id)}>
                  <FileText className="h-4 w-4 mr-1" />
                  Notes
                  <ChevronDown className={`ml-1 h-3 w-3 transition-transform ${isOpen ? "rotate-180" : ""}`} />
                </Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" className="h-8 w-8">
                    <MoreHorizontal className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onClick={() => setScheduleMeeting({
                      id: m.id,
                      date: m.date,
                      durationMinutes: m.durationMinutes,
                    })}
                  >
                    <Clock className="mr-2 h-4 w-4" /> Edit schedule
                  </DropdownMenuItem>
                  <DropdownMenuItem className="text-destructive" onClick={() => handleDelete(m.id)}>
                    <Trash2 className="mr-2 h-4 w-4" /> Delete
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
          {isOpen && m.notes && (
            <div className="mt-4 pt-4 border-t text-sm text-gray-600 bg-gray-50 p-4 rounded-md whitespace-pre-wrap">
              {m.notes}
            </div>
          )}
        </CardContent>
      </Card>
    );
  };

  return (
    <div className="p-8 max-w-6xl mx-auto space-y-8">
      <div className="flex justify-between items-end">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-3xl font-bold tracking-tight">{isOneOffHub ? "One-Off Events" : "Meetings"}</h1>
            {isOneOffHub && (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary">
                <Sparkles className="h-3.5 w-3.5" /> Invitation-led
              </span>
            )}
          </div>
          <p className="text-muted-foreground mt-2">
            {isOneOffHub
              ? "Create a standalone event, then prepare its invitation document and public RSVP link."
              : "Schedule and manage hub sessions."}
          </p>
        </div>
        <Dialog
          open={isCreateOpen}
          onOpenChange={(open) => {
            setIsCreateOpen(open);
            if (!open) setCreateError(null);
          }}
        >
          <DialogTrigger asChild>
            <Button><Plus className="mr-2 h-4 w-4" /> {isOneOffHub ? "Create One-Off Event" : "Add Meeting"}</Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{isOneOffHub ? "Create One-Off Event" : "Schedule Meeting"}</DialogTitle>
              {isOneOffHub && (
                <DialogDescription>
                  Save the event first, then you’ll add its custom message, private invitation file, selected recipients, and no-login RSVP link.
                </DialogDescription>
              )}
            </DialogHeader>
            <form onSubmit={handleCreate} className="space-y-4">
              <div className="space-y-2">
                <Label>{isOneOffHub ? "One-Off Event Hub" : "Hub"}</Label>
                <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm font-medium">
                  {activeCircle?.name ?? "No Hub selected"}
                </div>
              </div>
              {isOneOffHub && (
                <div className="rounded-lg border border-primary/20 bg-primary/5 p-3 text-sm">
                  <p className="font-medium text-foreground">This event will not have a meeting agenda.</p>
                  <p className="mt-1 text-muted-foreground">
                    Its setup continues with an invitation document, recipient list, delivery status, and public RSVP controls.
                  </p>
                </div>
              )}
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="meetingDate">Date (New Zealand)</Label>
                  <Input type="date" name="meetingDate" id="meetingDate" required />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="meetingTime">Time (New Zealand)</Label>
                  <MeetingTimeSelect name="meetingTime" />
                </div>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">
                  Times are available in 15-minute blocks and saved in Pacific/Auckland time.
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="durationMinutes">Duration (minutes)</Label>
                <Input
                  type="number"
                  name="durationMinutes"
                  id="durationMinutes"
                  min={1}
                  max={1440}
                  step={1}
                  defaultValue={60}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="keyInsight">{isOneOffHub ? "Event Focus (optional)" : "Key Insight (optional)"}</Label>
                <Input name="keyInsight" id="keyInsight" placeholder={isOneOffHub ? "What is this event about?" : "One memorable takeaway..."} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="notes">{isOneOffHub ? "Event Notes (optional)" : "Meeting Notes (optional)"}</Label>
                <Textarea name="notes" id="notes" rows={4} placeholder={isOneOffHub ? "Anything your event team should know..." : "Summary of discussion..."} />
              </div>
              {createError && <p role="alert" className="text-sm text-destructive">{createError}</p>}
              <DialogFooter>
                <Button type="submit" disabled={createMeeting.isPending || activeCircleId === null}>
                  {isOneOffHub ? "Save & Set Up Invitations" : "Save"}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>

      {isLoading ? (
        <div className="space-y-4">{[1,2,3].map(i=><div key={i} className="h-20 bg-muted animate-pulse rounded-lg"/>)}</div>
      ) : (
        <>
          {upcoming.length > 0 && (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold text-primary">{isOneOffHub ? "Upcoming One-Off Events" : "Upcoming"}</h2>
              {upcoming.map((m) => <MeetingRow key={m.id} m={m} />)}
            </div>
          )}
          <div className="space-y-4">
            <h2 className="text-lg font-semibold">{isOneOffHub ? "Past One-Off Events" : "Past Meetings"}</h2>
            {past.length === 0
              ? <p className="text-muted-foreground text-sm">No past {itemLabel}s yet.</p>
              : past.map((m) => <MeetingRow key={m.id} m={m} />)
            }
          </div>
        </>
      )}

      <Dialog open={agendaMeeting !== null} onOpenChange={(o) => !o && setAgendaMeeting(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Agenda{agendaMeeting ? ` — ${format(new Date(agendaMeeting.date), "MMMM d, yyyy")}` : ""}
            </DialogTitle>
          </DialogHeader>
          {agendaMeeting && <AgendaManager meetingId={agendaMeeting.id} />}
        </DialogContent>
      </Dialog>

      <Dialog open={scheduleMeeting !== null} onOpenChange={(open) => !open && setScheduleMeeting(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit schedule</DialogTitle>
            <DialogDescription>
              Changes are saved silently and do not send or resend invitations.
            </DialogDescription>
          </DialogHeader>
          {scheduleMeeting && (
            <form onSubmit={handleScheduleUpdate} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="schedule-date">Date (New Zealand)</Label>
                  <Input
                    type="date"
                    name="meetingDate"
                    id="schedule-date"
                    defaultValue={meetingDateParts(scheduleMeeting.date).date}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="schedule-time">Time (New Zealand)</Label>
                  <MeetingTimeSelect
                    name="meetingTime"
                    defaultValue={meetingDateParts(scheduleMeeting.date).time}
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="schedule-duration">Duration (minutes)</Label>
                <Input
                  type="number"
                  name="durationMinutes"
                  id="schedule-duration"
                  min={1}
                  max={1440}
                  step={1}
                  defaultValue={scheduleMeeting.durationMinutes}
                  required
                />
              </div>
              <DialogFooter>
                <Button type="submit" disabled={updateMeeting.isPending}>Save schedule</Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={rosterMeeting !== null} onOpenChange={(o) => !o && setRosterMeeting(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              RSVPs{rosterMeeting ? ` — ${format(new Date(rosterMeeting.date), "MMMM d, yyyy")}` : ""}
            </DialogTitle>
          </DialogHeader>
          {rosterMeeting && <RosterList meetingId={rosterMeeting.id} />}
        </DialogContent>
      </Dialog>

      <Dialog open={inviteeMeeting !== null} onOpenChange={(o) => !o && setInviteeMeeting(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              Manage Invitees{inviteeMeeting ? ` — ${format(new Date(inviteeMeeting.date), "MMMM d, yyyy")}` : ""}
            </DialogTitle>
            <DialogDescription>
              Select members, update RSVPs, and explicitly send invitations or reminders for this meeting.
            </DialogDescription>
          </DialogHeader>
          {inviteeMeeting && (
            <InviteeManager key={inviteeMeeting.id} meetingId={inviteeMeeting.id} />
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={invitationMeeting !== null} onOpenChange={(o) => !o && setInvitationMeeting(null)}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>
              Invitation Setup{invitationMeeting ? ` — ${format(new Date(invitationMeeting.date), "MMMM d, yyyy")}` : ""}
            </DialogTitle>
            <DialogDescription>
              Write the invitation message and manage who receives it.
            </DialogDescription>
          </DialogHeader>
          {invitationMeeting && meetings.find(m => m.id === invitationMeeting.id) && (
            <OneOffInvitationManager meeting={meetings.find(m => m.id === invitationMeeting.id)!} onDone={() => setInvitationMeeting(null)} />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function InviteeManager({ meetingId }: { meetingId: number }) {
  const queryClient = useQueryClient();
  const initialBatch = useInitialInvitationBatch(meetingId);
  const { data: invitees, isLoading, isError, error } = useListMeetingInvitees(meetingId, {
    query: { queryKey: getListMeetingInviteesQueryKey(meetingId), staleTime: 0, refetchOnMount: "always" },
  });
  const setInvitees = useSetMeetingInvitees();
  const setResponse = useSetMeetingInviteeResponse();
  const resendInvitation = useResendRecurringInvitation();
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAttendeeId, setBusyAttendeeId] = useState<number | null>(null);
  const inviteeList = invitees ?? [];

  useEffect(() => {
    const nextSelectedIds = (invitees ?? [])
      .filter((invitee) => invitee.invited)
      .map((invitee) => invitee.attendeeId);
    setSelectedIds((current) => {
      const isSameSelection =
        current.length === nextSelectedIds.length &&
        current.every((id) => nextSelectedIds.includes(id));
      return isSameSelection ? current : nextSelectedIds;
    });
  }, [invitees]);

  const toggleInvitee = (attendeeId: number, checked: boolean) => {
    setSelectedIds((current) =>
      checked
        ? current.includes(attendeeId) ? current : [...current, attendeeId]
        : current.filter((id) => id !== attendeeId),
    );
  };

  const save = () => {
    setSaveError(null);
    setNotice(null);
    setInvitees.mutate(
      { id: meetingId, data: { attendeeIds: selectedIds } },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListMeetingInviteesQueryKey(meetingId) });
          queryClient.invalidateQueries({ queryKey: getListMeetingResponsesQueryKey(meetingId) });
          queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey() });
          setNotice("Selection saved. No email was sent.");
        },
        onError: (error) => setSaveError(error.message || "Unable to save invitees."),
      },
    );
  };

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: getListMeetingInviteesQueryKey(meetingId) });
    queryClient.invalidateQueries({ queryKey: getListMeetingResponsesQueryKey(meetingId) });
    queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey() });
  };

  const updateResponse = async (attendeeId: number, status: "attending" | "not_attending" | "no_response") => {
    setBusyAttendeeId(attendeeId);
    setSaveError(null);
    setNotice(null);
    try {
      await setResponse.mutateAsync({ id: meetingId, attendeeId, data: { status } });
      refresh();
      setNotice("RSVP updated. No email was sent.");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Unable to update RSVP.");
    } finally {
      setBusyAttendeeId(null);
    }
  };

  const send = () => {
    setSaveError(null);
    setNotice(null);
    void initialBatch.run();
  };

  const remind = async (attendeeId: number) => {
    setBusyAttendeeId(attendeeId);
    setSaveError(null);
    setNotice(null);
    try {
      const result = await resendInvitation.mutateAsync({ id: meetingId, attendeeId });
      refresh();
      if (result.failures.length || result.sentCount !== 1) setSaveError("Reminder could not be delivered. The existing RSVP link remains valid.");
      else setNotice("Reminder sent. Previous RSVP links remain valid.");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Unable to send reminder.");
    } finally {
      setBusyAttendeeId(null);
    }
  };

  if (isLoading) {
    return <div className="space-y-3">{[1, 2, 3].map((i) => <div key={i} className="h-14 animate-pulse rounded-md bg-muted" />)}</div>;
  }

  if (isError) {
    return (
      <p role="alert" className="py-6 text-center text-sm text-destructive">
        Unable to load Hub members. {error.message || "Please try again."}
      </p>
    );
  }

  if (inviteeList.length === 0) {
    return <p className="py-6 text-center text-sm text-muted-foreground">No attendee members are available in this Hub yet.</p>;
  }

  const protectedIds = inviteeList.filter((invitee) => invitee.invited && (invitee.invitationSentAt || invitee.responseStatus !== "no_response")).map((invitee) => invitee.attendeeId);
  const allSelected = selectedIds.length === inviteeList.length;
  const hasUnsavedSelection = selectedIds.length !== inviteeList.filter((invitee) => invitee.invited).length
    || selectedIds.some((id) => !inviteeList.find((invitee) => invitee.attendeeId === id)?.invited);
  const unsentCount = inviteeList.filter((invitee) => invitee.invited && !invitee.invitationSentAt).length;
  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">Saving the selection and editing RSVPs never sends email. Sent invitations and recorded RSVPs cannot be removed here.</p>
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="text-muted-foreground">{selectedIds.length} of {inviteeList.length} selected</span>
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => setSelectedIds(inviteeList.map((invitee) => invitee.attendeeId))} disabled={allSelected || setInvitees.isPending || initialBatch.isSending}>
            Select all
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setSelectedIds(protectedIds)} disabled={selectedIds.length === protectedIds.length || setInvitees.isPending || initialBatch.isSending}>
            Clear
          </Button>
        </div>
      </div>
      <div className="max-h-[45vh] divide-y overflow-y-auto rounded-md border">
        {inviteeList.map((invitee) => {
          const isSelected = selectedIds.includes(invitee.attendeeId);
          const protectedHistory = protectedIds.includes(invitee.attendeeId);
          return (
            <div
              key={invitee.attendeeId}
              className="flex flex-wrap items-center gap-3 px-4 py-3 hover:bg-muted/50"
            >
              <Checkbox
                id={`meeting-${meetingId}-attendee-${invitee.attendeeId}`}
                checked={isSelected}
                onCheckedChange={(checked) => toggleInvitee(invitee.attendeeId, checked === true)}
                disabled={setInvitees.isPending || protectedHistory || initialBatch.isSending}
              />
              <label htmlFor={`meeting-${meetingId}-attendee-${invitee.attendeeId}`} className="min-w-32 flex-1" title={protectedHistory ? "Sent invitations and recorded RSVPs are kept for audit history." : undefined}>
                <span className="block truncate text-sm font-medium">{invitee.attendeeName}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {invitee.attendeeCompany ? `${invitee.attendeeCompany} · ` : ""}{invitee.attendeeEmail}
                </span>
              </label>
              {invitee.invited && (
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label={`RSVP status for ${invitee.attendeeName}`}
                    value={invitee.responseStatus}
                    onChange={(event) => updateResponse(invitee.attendeeId, event.target.value as "attending" | "not_attending" | "no_response")}
                    disabled={busyAttendeeId !== null || hasUnsavedSelection || initialBatch.isSending}
                    className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                  >
                    <option value="no_response">No response</option>
                    <option value="attending">Attending</option>
                    <option value="not_attending">Not attending</option>
                  </select>
                  <span className={invitee.invitationSentAt ? "text-xs text-green-700" : "text-xs text-amber-700"}>
                    {invitee.invitationSentAt
                      ? `Emailed ${format(new Date(invitee.invitationSentAt), "MMM d")} · ${Math.max(0, invitee.invitationSendCount - 1)} reminders`
                      : "Email not sent"}
                  </span>
                  {invitee.invitationSentAt && (
                    <Button type="button" variant="ghost" size="sm" disabled={busyAttendeeId !== null || hasUnsavedSelection || initialBatch.isSending} onClick={() => remind(invitee.attendeeId)}>
                      <RefreshCw className="mr-1 h-3.5 w-3.5" /> Send reminder
                    </Button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {initialBatch.progress && (
        <p role="status" className="text-sm">
          Invitation batch: {initialBatch.progress.processed} of {initialBatch.progress.total} checked; {initialBatch.progress.sent} sent; {initialBatch.progress.failed} failed.
          {initialBatch.waitingSeconds !== null ? ` Graph asked us to wait ${initialBatch.waitingSeconds} seconds.` : " Reopen in the same browser to resume if interrupted."}
        </p>
      )}
      {initialBatch.feedback && <p role="status" className="text-sm text-green-700">{initialBatch.feedback.sent} invitations sent; {initialBatch.feedback.failed} failed.</p>}
      {initialBatch.error && <p role="alert" className="text-sm text-destructive">{initialBatch.error}</p>}
      {saveError && <p role="alert" className="text-sm text-destructive">{saveError}</p>}
      {notice && <p role="status" className="text-sm text-green-700">{notice}</p>}
      <DialogFooter>
        <Button type="button" variant="secondary" onClick={save} disabled={setInvitees.isPending || initialBatch.isSending || !hasUnsavedSelection || busyAttendeeId !== null}>
          {setInvitees.isPending ? "Saving..." : "Save selection"}
        </Button>
        <Button type="button" onClick={send} disabled={setInvitees.isPending || initialBatch.isSending || hasUnsavedSelection || (!initialBatch.progress && unsentCount === 0) || busyAttendeeId !== null}>
          <Send className="mr-1 h-4 w-4" /> {initialBatch.progress ? "Resume invitation batch" : `Send to ${unsentCount} unsent`}
        </Button>
      </DialogFooter>
    </div>
  );
}

function RosterList({ meetingId }: { meetingId: number }) {
  const { data: responses = [], isLoading } = useListMeetingResponses(meetingId, {
    query: {
      queryKey: getListMeetingResponsesQueryKey(meetingId),
      staleTime: 0,
      refetchOnMount: "always",
      refetchInterval: 5_000,
    },
  });

  if (isLoading) {
    return <div className="space-y-2">{[1, 2, 3].map((i) => <div key={i} className="h-10 bg-muted animate-pulse rounded" />)}</div>;
  }
  if (responses.length === 0) {
    return <p className="text-sm text-muted-foreground">No attendees have been invited to this meeting.</p>;
  }

  const badge = (status: string) => {
    if (status === "attending") return <span className="inline-flex items-center gap-1 text-xs font-medium text-green-700"><Check className="h-3.5 w-3.5" /> Attending</span>;
    if (status === "not_attending") return <span className="inline-flex items-center gap-1 text-xs font-medium text-gray-500"><X className="h-3.5 w-3.5" /> Not attending</span>;
    return <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-600"><Clock className="h-3.5 w-3.5" /> No response</span>;
  };

  return (
    <div className="divide-y max-h-[60vh] overflow-y-auto">
      {responses.map((r) => (
        <div key={r.attendeeId} className="flex items-center justify-between py-3">
          <div>
            <p className="text-sm font-medium">{r.attendeeName}</p>
            {r.attendeeCompany && <p className="text-xs text-muted-foreground">{r.attendeeCompany}</p>}
          </div>
          {badge(r.status)}
        </div>
      ))}
    </div>
  );
}
