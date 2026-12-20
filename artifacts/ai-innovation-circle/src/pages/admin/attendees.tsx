import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  getListAttendeesQueryKey,
  getListCirclesQueryKey,
  getListHubRegistrationsQueryKey,
  getListMeetingInviteesQueryKey,
  getListMeetingResponsesQueryKey,
  getListMeetingsQueryKey,
  type Attendee,
  useCreateAttendee,
  useDeleteAttendee,
  useImportAttendees,
  useListAttendees,
  useListHubRegistrations,
  useListMeetingInvitees,
  useListMeetingResponses,
  useListMeetings,
  useAddHubRegistrationToMeeting,
  useDeleteHubRegistration,
} from "@workspace/api-client-react";
import { useActiveCircle } from "@/contexts/CircleContext";
import { useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  AlertCircle,
  CalendarPlus,
  CheckCircle2,
  Clock,
  Download,
  FileSpreadsheet,
  Loader2,
  Trash2,
  Upload,
  Users,
  ClipboardList,
  Plus,
  XCircle,
} from "lucide-react";

const MAX_CSV_BYTES = 1_000_000;
const MAX_IMPORT_ROWS = 1_000;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const attendeeTemplateCsv = [
  "name,email,company",
  "Alex Morgan,alex.morgan@example.com,Example Company",
].join("\n");

type PreviewStatus = "valid" | "invalid" | "duplicate_file" | "duplicate_existing";

interface PreviewRow {
  rowNumber: number;
  name: string;
  email: string;
  company: string;
  status: PreviewStatus;
  errors: string[];
}

interface ImportSummary {
  createdCount: number;
  skippedCount: number;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentValue = "";
  let inQuotes = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    const nextCharacter = text[index + 1];

    if (inQuotes) {
      if (character === '"' && nextCharacter === '"') {
        currentValue += '"';
        index += 1;
      } else if (character === '"') {
        inQuotes = false;
      } else {
        currentValue += character;
      }
    } else if (character === '"') {
      inQuotes = true;
    } else if (character === ",") {
      currentRow.push(currentValue);
      currentValue = "";
    } else if (character === "\n") {
      currentRow.push(currentValue);
      if (currentRow.some((value) => value.trim() !== "")) rows.push(currentRow);
      currentRow = [];
      currentValue = "";
    } else if (character !== "\r") {
      currentValue += character;
    }
  }

  if (currentValue !== "" || currentRow.length > 0) {
    currentRow.push(currentValue);
    if (currentRow.some((value) => value.trim() !== "")) rows.push(currentRow);
  }

  return rows;
}

function getStatusLabel(status: PreviewStatus): string {
  if (status === "valid") return "Ready";
  if (status === "invalid") return "Needs attention";
  if (status === "duplicate_file") return "Duplicate in file";
  return "Already registered";
}

function getStatusVariant(status: PreviewStatus): "default" | "secondary" | "destructive" {
  if (status === "valid") return "default";
  if (status === "invalid") return "destructive";
  return "secondary";
}

function formatNzDateTime(value: string) {
  return new Intl.DateTimeFormat("en-NZ", {
    timeZone: "Pacific/Auckland",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function downloadAttendeeTemplate() {
  const blob = new Blob([`${attendeeTemplateCsv}\n`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "attendee-template.csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

export default function AdminAttendees() {
  const queryClient = useQueryClient();
  const { activeCircleId, activeCircle } = useActiveCircle();
  const params = activeCircleId !== null ? { circleId: activeCircleId } : undefined;
  const { data: attendees = [], isLoading } = useListAttendees(params, {
    query: { enabled: activeCircleId !== null, queryKey: getListAttendeesQueryKey(params) },
  });
  const createAttendee = useCreateAttendee();
  const deleteAttendee = useDeleteAttendee();
  const importAttendees = useImportAttendees();
  const deleteRegistration = useDeleteHubRegistration();

  const isRecurring = activeCircle?.cadence !== "one-off";
  const { data: meetings = [], isLoading: isLoadingMeetings } = useListMeetings(params, {
    query: {
      enabled: activeCircleId !== null,
      queryKey: getListMeetingsQueryKey(params),
    },
  });
  const defaultRsvpMeeting = useMemo(() => {
    if (meetings.length === 0) return null;
    const now = Date.now();
    const upcoming = meetings
      .filter((meeting) => new Date(meeting.date).getTime() >= now)
      .sort((first, second) => new Date(first.date).getTime() - new Date(second.date).getTime());
    if (upcoming[0]) return upcoming[0];
    return [...meetings].sort(
      (first, second) => new Date(second.date).getTime() - new Date(first.date).getTime(),
    )[0] ?? null;
  }, [meetings]);

  const [rsvpMeetingIdOverride, setRsvpMeetingIdOverride] = useState<number | null>(null);
  useEffect(() => {
    setRsvpMeetingIdOverride(null);
  }, [activeCircleId]);

  const rsvpMeeting = useMemo(() => {
    if (rsvpMeetingIdOverride !== null) {
      const matched = meetings.find((meeting) => meeting.id === rsvpMeetingIdOverride);
      if (matched) return matched;
    }
    return defaultRsvpMeeting;
  }, [defaultRsvpMeeting, meetings, rsvpMeetingIdOverride]);

  const oneOffEventMeeting = !isRecurring ? rsvpMeeting : null;
  const oneOffMeetingId = oneOffEventMeeting?.id ?? 0;
  const { data: oneOffInvitees = [] } = useListMeetingInvitees(oneOffMeetingId, {
    query: {
      enabled: oneOffEventMeeting !== null,
      queryKey: getListMeetingInviteesQueryKey(oneOffMeetingId),
    },
  });
  const oneOffInviteeByAttendeeId = useMemo(
    () => new Map(oneOffInvitees.map((invitee) => [invitee.attendeeId, invitee])),
    [oneOffInvitees],
  );
  const rsvpMeetingId = rsvpMeeting?.id ?? 0;
  const { data: rsvpResponses = [] } = useListMeetingResponses(rsvpMeetingId, {
    query: {
      enabled: rsvpMeeting !== null,
      queryKey: getListMeetingResponsesQueryKey(rsvpMeetingId),
    },
  });
  const rsvpStatusByAttendeeId = useMemo(() => {
    const map = new Map<number, "attending" | "not_attending" | "no_response">();
    for (const response of rsvpResponses) {
      if (response.status === "attending" || response.status === "not_attending") {
        map.set(response.attendeeId, response.status);
      }
    }
    return map;
  }, [rsvpResponses]);

  const { attendingAttendees, awaitingOrDeclinedAttendees, declinedCount, awaitingCount } = useMemo(() => {
    const attending: typeof attendees = [];
    const awaiting: typeof attendees = [];
    const declined: typeof attendees = [];

    for (const attendee of attendees) {
      const status = rsvpStatusByAttendeeId.get(attendee.id) ?? "no_response";
      if (status === "attending") attending.push(attendee);
      else if (status === "not_attending") declined.push(attendee);
      else awaiting.push(attendee);
    }

    attending.sort((a, b) => a.name.localeCompare(b.name));
    awaiting.sort((a, b) => a.name.localeCompare(b.name));
    declined.sort((a, b) => a.name.localeCompare(b.name));

    return {
      attendingAttendees: attending,
      awaitingOrDeclinedAttendees: [...awaiting, ...declined],
      declinedCount: declined.length,
      awaitingCount: awaiting.length,
    };
  }, [attendees, rsvpStatusByAttendeeId]);
  const { data: registrations = [], isLoading: isLoadingRegistrations } = useListHubRegistrations(
    activeCircleId ?? 0,
    {
      query: {
        enabled: activeCircleId !== null && isRecurring,
        queryKey: getListHubRegistrationsQueryKey(activeCircleId ?? 0),
      },
    }
  );
  const addRegistrationToMeeting = useAddHubRegistrationToMeeting();

  const [isAddOpen, setIsAddOpen] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [importRows, setImportRows] = useState<PreviewRow[]>([]);
  const [importError, setImportError] = useState<string | null>(null);
  const [importSummary, setImportSummary] = useState<ImportSummary | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Attendee | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteRegistrationTarget, setDeleteRegistrationTarget] = useState<number | null>(null);
  const [registrationToAdd, setRegistrationToAdd] = useState<number | null>(null);
  const [selectedMeetingId, setSelectedMeetingId] = useState("");
  const [addRegistrationError, setAddRegistrationError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const existingEmails = useMemo(
    () => new Set(attendees.map((attendee) => attendee.email.trim().toLowerCase())),
    [attendees],
  );
  const pendingRegistrations = useMemo(
    () => registrations.filter((registration) => registration.promotedAt === null),
    [registrations],
  );
  const validImportRows = importRows.filter((row) => row.status === "valid");
  const skippedImportRows = importRows.length - validImportRows.length;
  const canImport = activeCircleId !== null && activeCircle?.status === "active";

  const invalidateAttendeeQueries = () => {
    queryClient.invalidateQueries({ queryKey: getListAttendeesQueryKey(params) });
    queryClient.invalidateQueries({ queryKey: getListAttendeesQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListCirclesQueryKey() });
    if (activeCircleId !== null) {
      queryClient.invalidateQueries({ queryKey: getListHubRegistrationsQueryKey(activeCircleId) });
    }
    queryClient.invalidateQueries({
      predicate: (query) =>
        typeof query.queryKey[0] === "string" &&
        query.queryKey[0].startsWith("/api/meetings/") &&
        query.queryKey[0].endsWith("/invitees"),
    });
  };

  const addImportedAttendeesToCache = (created: Attendee[]) => {
    const imported = created.map((attendee) => ({
      ...attendee,
      lastActivityAt: null,
      goalCount: 0,
      surveyResponseCount: 0,
    }));
    const mergeAttendees = (current: typeof attendees | undefined) => {
      const byId = new Map((current ?? []).map((attendee) => [attendee.id, attendee]));
      for (const attendee of imported) byId.set(attendee.id, attendee);
      return [...byId.values()].sort((first, second) => first.name.localeCompare(second.name));
    };

    queryClient.setQueryData<typeof attendees>(getListAttendeesQueryKey(params), mergeAttendees);
    queryClient.setQueryData<typeof attendees>(getListAttendeesQueryKey(), mergeAttendees);
  };

  const resetImport = () => {
    setImportFileName(null);
    setImportRows([]);
    setImportError(null);
    setImportSummary(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleCreate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (activeCircleId === null) return;

    const form = event.currentTarget;
    const formData = new FormData(form);
    const company = (formData.get("company") as string).trim();
    setCreateError(null);

    createAttendee.mutate(
      {
        data: {
          name: (formData.get("name") as string).trim(),
          email: (formData.get("email") as string).trim(),
          company: company || undefined,
          circleId: activeCircleId,
        },
      },
      {
        onSuccess: () => {
          invalidateAttendeeQueries();
          form.reset();
          setIsAddOpen(false);
        },
        onError: (error) => setCreateError(error.message || "Unable to add attendee."),
      },
    );
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setImportFileName(file.name);
    setImportRows([]);
    setImportSummary(null);
    setImportError(null);

    if (!file.name.toLowerCase().endsWith(".csv")) {
      setImportError("Choose a CSV file.");
      return;
    }
    if (file.size > MAX_CSV_BYTES) {
      setImportError("CSV files must be smaller than 1 MB.");
      return;
    }
    if (isLoading) {
      setImportError("Current attendees are still loading. Please choose the file again in a moment.");
      return;
    }

    try {
      const rows = parseCsv(await file.text());
      if (rows.length < 2) {
        setImportError("The CSV must include a header row and at least one contact.");
        return;
      }
      if (rows.length - 1 > MAX_IMPORT_ROWS) {
        setImportError(`CSV files can contain up to ${MAX_IMPORT_ROWS.toLocaleString()} contacts.`);
        return;
      }

      const headers = rows[0].map((header, index) =>
        header.trim().replace(index === 0 ? /^\uFEFF/ : /^/, "").toLowerCase(),
      );
      const nameColumn = headers.indexOf("name");
      const emailColumn = headers.indexOf("email");
      const companyColumn = headers.indexOf("company");

      if (nameColumn === -1 || emailColumn === -1) {
        setImportError('The CSV must have "name" and "email" columns. "company" is optional.');
        return;
      }

      const seenEmails = new Set<string>();
      const previewRows = rows.slice(1).map((values, index): PreviewRow => {
        const rowNumber = index + 2;
        const name = values[nameColumn]?.trim() ?? "";
        const email = values[emailColumn]?.trim().toLowerCase() ?? "";
        const company = companyColumn >= 0 ? values[companyColumn]?.trim() ?? "" : "";
        const errors: string[] = [];

        if (!name) errors.push("Name is required");
        if (!email) errors.push("Email is required");
        else if (!emailPattern.test(email)) errors.push("Email is not valid");

        let status: PreviewStatus = errors.length > 0 ? "invalid" : "valid";
        if (status === "valid") {
          if (existingEmails.has(email)) status = "duplicate_existing";
          else if (seenEmails.has(email)) status = "duplicate_file";
          else seenEmails.add(email);
        }

        return { rowNumber, name, email, company, status, errors };
      });
      setImportRows(previewRows);
    } catch {
      setImportError("Unable to read this file. Please choose a valid CSV.");
    }
  };

  const handleImport = () => {
    if (!canImport || validImportRows.length === 0) return;
    setImportError(null);

    importAttendees.mutate(
      {
        data: {
          circleId: activeCircleId,
          attendees: validImportRows.map(({ name, email, company }) => ({
            name,
            email,
            company: company || undefined,
          })),
        },
      },
      {
        onSuccess: (result) => {
          addImportedAttendeesToCache(result.created);
          invalidateAttendeeQueries();
          setImportSummary({
            createdCount: result.createdCount,
            skippedCount: skippedImportRows + result.skippedCount,
          });
        },
        onError: (error) => setImportError(error.message || "Unable to import attendees."),
      },
    );
  };

  const handleDelete = () => {
    if (!deleteTarget) return;
    setDeleteError(null);
    deleteAttendee.mutate(
      { id: deleteTarget.id },
      {
        onSuccess: () => {
          invalidateAttendeeQueries();
          setDeleteTarget(null);
        },
        onError: (error) => setDeleteError(error.message || "Unable to delete attendee."),
      },
    );
  };

  const handleDeleteRegistration = () => {
    if (deleteRegistrationTarget === null || activeCircleId === null) return;
    deleteRegistration.mutate(
      { id: activeCircleId, registrationId: deleteRegistrationTarget },
      {
        onSuccess: () => {
          invalidateAttendeeQueries();
          setDeleteRegistrationTarget(null);
        },
      }
    );
  };

  const openAddRegistration = (registrationId: number) => {
    setRegistrationToAdd(registrationId);
    setSelectedMeetingId("");
    setAddRegistrationError(null);
  };

  const closeAddRegistration = () => {
    if (addRegistrationToMeeting.isPending) return;
    setRegistrationToAdd(null);
    setSelectedMeetingId("");
    setAddRegistrationError(null);
  };

  const handleAddRegistrationToMeeting = () => {
    if (registrationToAdd === null || !selectedMeetingId) return;
    const meetingId = Number(selectedMeetingId);
    setAddRegistrationError(null);
    addRegistrationToMeeting.mutate(
      { id: meetingId, registrationId: registrationToAdd },
      {
        onSuccess: (invitee) => {
          if (activeCircleId !== null) {
            queryClient.setQueryData(
              getListHubRegistrationsQueryKey(activeCircleId),
              (current: typeof registrations | undefined) =>
                current?.filter((registration) => registration.id !== registrationToAdd),
            );
          }
          invalidateAttendeeQueries();
          queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey(params) });
          queryClient.invalidateQueries({ queryKey: getListMeetingsQueryKey() });
          queryClient.invalidateQueries({ queryKey: getListMeetingInviteesQueryKey(meetingId) });
          queryClient.invalidateQueries({ queryKey: getListMeetingResponsesQueryKey(meetingId) });

          if (!invitee.invitationSentAt) {
            setAddRegistrationError(
              "The attendee was added, but the meeting invitation could not be delivered. Check email settings and try again.",
            );
            return;
          }

          closeAddRegistration();
        },
        onError: (error) => {
          setAddRegistrationError(error.message || "Unable to add this registration to the meeting.");
        },
      },
    );
  };

  const renderAttendeeCard = (a: (typeof attendees)[number]) => {
    const rsvpStatus = rsvpStatusByAttendeeId.get(a.id) ?? "no_response";
    const delivery = !isRecurring && oneOffEventMeeting ? oneOffInviteeByAttendeeId.get(a.id) : undefined;
    const wasEmailed = Boolean(delivery?.invitationSentAt);
    const reminderCount = Math.max(0, (delivery?.invitationSendCount ?? 0) - 1);

    return (
      <Card
        key={a.id}
        data-testid={`card-attendee-${a.id}`}
        className={rsvpMeeting && rsvpStatus === "attending" ? "border-green-200/80 bg-green-50/20" : undefined}
      >
        <CardContent className="p-3 space-y-2">
          <div className="flex items-start gap-2.5">
            <div className="h-7 w-7 shrink-0 rounded-full bg-primary/10 flex items-center justify-center text-primary font-semibold text-xs mt-0.5">
              {a.name.charAt(0).toUpperCase()}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <p className="text-sm font-semibold truncate leading-tight" data-testid={`text-attendee-name-${a.id}`}>
                  {a.name}
                </p>
                {a.role === "admin" && (
                  <Badge variant="secondary" className="shrink-0 text-[10px] px-1.5 py-0 h-4">
                    Admin
                  </Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground truncate mt-0.5" data-testid={`text-attendee-email-${a.id}`}>
                {a.email}
              </p>
              {a.company && (
                <p className="text-[11px] text-muted-foreground/90 truncate">{a.company}</p>
              )}
            </div>
            {a.role !== "admin" && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive -mr-1 -mt-1"
                title="Delete attendee"
                aria-label={`Delete ${a.name}`}
                onClick={() => {
                  setDeleteError(null);
                  setDeleteTarget(a);
                }}
                data-testid={`button-delete-attendee-${a.id}`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>

          {(rsvpMeeting || (!isRecurring && oneOffEventMeeting)) && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid={!isRecurring && oneOffEventMeeting ? `delivery-status-${a.id}` : undefined}>
              {rsvpMeeting && (
                rsvpStatus === "attending" ? (
                  <Badge className="bg-green-100 text-green-800 hover:bg-green-100 text-[10px] px-1.5 py-0 h-5 gap-1">
                    <CheckCircle2 className="h-3 w-3" />
                    Attending
                  </Badge>
                ) : rsvpStatus === "not_attending" ? (
                  <Badge variant="secondary" className="bg-rose-100/80 text-rose-800 hover:bg-rose-100/80 text-[10px] px-1.5 py-0 h-5 gap-1">
                    <XCircle className="h-3 w-3" />
                    Declined
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-muted-foreground text-[10px] px-1.5 py-0 h-5 gap-1 font-normal">
                    <Clock className="h-3 w-3" />
                    No response
                  </Badge>
                )
              )}

              {!isRecurring && oneOffEventMeeting && (
                <>
                  <Badge
                    className={`text-[10px] px-1.5 py-0 h-5 ${
                      wasEmailed
                        ? "bg-green-100 text-green-800 hover:bg-green-100"
                        : "bg-red-100 text-red-800 hover:bg-red-100"
                    }`}
                  >
                    {wasEmailed ? "EMAILED" : "EMAIL NOT SENT"}
                  </Badge>
                  <Badge
                    variant="secondary"
                    className={`text-[10px] px-1.5 py-0 h-5 ${
                      reminderCount > 0 ? "bg-green-100 text-green-800 hover:bg-green-100" : ""
                    }`}
                  >
                    {reminderCount > 0
                      ? `${reminderCount} REMINDER${reminderCount === 1 ? "" : "S"}`
                      : "NO REMINDER"}
                  </Badge>
                </>
              )}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 border-t pt-2 text-[11px] text-muted-foreground">
            <div className="flex items-center gap-2.5">
              {isRecurring && (
                <span>
                  <span className="font-semibold text-foreground">{(a as any).goalCount ?? 0}</span> Goals
                </span>
              )}
              <span className="inline-flex items-center gap-1">
                <ClipboardList className="h-3 w-3" />
                <span className="font-semibold text-foreground">{(a as any).surveyResponseCount ?? 0}</span> Surveys
              </span>
            </div>
            <span className="shrink-0">
              {format(new Date(a.createdAt), "MMM d, yyyy")}
            </span>
          </div>
        </CardContent>
      </Card>
    );
  };

  return (
    <div className="w-full px-6 py-6 lg:px-8 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Attendees</h1>
          <p className="text-muted-foreground mt-1" data-testid="text-attendee-count">
            {attendees.length} member{attendees.length !== 1 ? "s" : ""} in the hub
            {rsvpMeeting ? ` · ${attendingAttendees.length} attending` : ""}.
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {meetings.length > 1 && rsvpMeeting && (
            <div className="flex items-center gap-2 mr-1">
              <span className="text-xs font-medium text-muted-foreground whitespace-nowrap">RSVP for:</span>
              <Select
                value={String(rsvpMeeting.id)}
                onValueChange={(value) => setRsvpMeetingIdOverride(Number(value))}
              >
                <SelectTrigger className="h-9 w-[200px] text-xs" data-testid="select-attendees-rsvp-meeting">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[...meetings]
                    .sort((first, second) => new Date(second.date).getTime() - new Date(first.date).getTime())
                    .map((meeting) => (
                      <SelectItem key={meeting.id} value={String(meeting.id)}>
                        {format(new Date(meeting.date), "MMM d, yyyy")}
                        {meeting.keyInsight ? ` — ${meeting.keyInsight}` : ""}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <Button
            type="button"
            variant="outline"
            onClick={downloadAttendeeTemplate}
            data-testid="button-download-attendee-template"
          >
            <Download className="mr-2 h-4 w-4" />
            Download CSV template
          </Button>
          <Dialog
            open={isImportOpen}
            onOpenChange={(open) => {
              setIsImportOpen(open);
              if (!open) resetImport();
            }}
          >
            <DialogTrigger asChild>
              <Button variant="outline" disabled={!canImport} data-testid="button-open-attendee-import">
                <Upload className="mr-2 h-4 w-4" />
                Import CSV
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-3xl">
              <DialogHeader>
                <DialogTitle>{importSummary ? "Import complete" : "Import attendees from CSV"}</DialogTitle>
                <DialogDescription>
                  {importSummary
                    ? "Your Hub roster has been updated."
                    : activeCircle
                      ? `Add contacts to ${activeCircle.name}. Use a CSV with name, email, and optional company columns.`
                      : "Select a Hub before importing attendees."}
                </DialogDescription>
              </DialogHeader>

              {importSummary ? (
                <div className="space-y-4">
                  <div className="flex items-start gap-3 rounded-lg border border-green-200 bg-green-50 p-4 text-green-900">
                    <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0" />
                    <div>
                      <p className="font-semibold" data-testid="text-import-created-count">
                        {importSummary.createdCount} attendee{importSummary.createdCount !== 1 ? "s" : ""} added
                      </p>
                      {importSummary.skippedCount > 0 && (
                        <p className="mt-1 text-sm">
                          {importSummary.skippedCount} row{importSummary.skippedCount !== 1 ? "s" : ""} skipped because
                          they were invalid or already registered.
                        </p>
                      )}
                    </div>
                  </div>
                  <DialogFooter>
                    <Button
                      onClick={() => setIsImportOpen(false)}
                      data-testid="button-close-import-summary"
                    >
                      Done
                    </Button>
                  </DialogFooter>
                </div>
              ) : (
                <>
                  {!importFileName && (
                    <div className="rounded-lg border border-dashed p-8 text-center">
                      <FileSpreadsheet className="mx-auto h-10 w-10 text-muted-foreground" />
                      <p className="mt-3 font-medium">Choose a CSV contact list</p>
                      <p className="mt-1 text-sm text-muted-foreground">
                        Required columns: name and email. Optional column: company.
                      </p>
                      <p className="mt-2 text-xs text-muted-foreground">
                        Imports are added to the active Hub. The template includes an example row you can replace.
                      </p>
                      <input
                        ref={fileInputRef}
                        id="attendee-csv-file"
                        type="file"
                        accept=".csv,text/csv"
                        className="sr-only"
                        onChange={handleFileChange}
                        data-testid="input-attendee-csv-file"
                      />
                      <Button
                        type="button"
                        className="mt-5"
                        onClick={() => fileInputRef.current?.click()}
                        data-testid="button-choose-attendee-csv"
                      >
                        Choose CSV file
                      </Button>
                    </div>
                  )}

                  {importFileName && (
                    <div className="space-y-4">
                      <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/30 p-3">
                        <div className="flex min-w-0 items-center gap-2">
                          <FileSpreadsheet className="h-5 w-5 shrink-0 text-muted-foreground" />
                          <span className="truncate text-sm font-medium" data-testid="text-import-file-name">
                            {importFileName}
                          </span>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => fileInputRef.current?.click()}
                          data-testid="button-replace-attendee-csv"
                        >
                          Choose different file
                        </Button>
                      </div>

                      {importRows.length > 0 && (
                        <>
                          <div className="flex flex-wrap gap-2 text-sm" data-testid="text-import-preview-summary">
                            <Badge>{validImportRows.length} ready to import</Badge>
                            {skippedImportRows > 0 && (
                              <Badge variant="secondary">{skippedImportRows} will be skipped</Badge>
                            )}
                          </div>
                          <ScrollArea className="h-72 rounded-md border">
                            <Table>
                              <TableHeader>
                                <TableRow>
                                  <TableHead>Row</TableHead>
                                  <TableHead>Name</TableHead>
                                  <TableHead>Email</TableHead>
                                  <TableHead>Status</TableHead>
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {importRows.map((row) => (
                                  <TableRow key={row.rowNumber} data-testid={`row-import-preview-${row.rowNumber}`}>
                                    <TableCell className="text-muted-foreground">{row.rowNumber}</TableCell>
                                    <TableCell className="max-w-40 truncate">{row.name || "—"}</TableCell>
                                    <TableCell className="max-w-56 truncate">{row.email || "—"}</TableCell>
                                    <TableCell>
                                      <div className="space-y-1">
                                        <Badge
                                          variant={getStatusVariant(row.status)}
                                          data-testid={`status-import-row-${row.rowNumber}`}
                                        >
                                          {getStatusLabel(row.status)}
                                        </Badge>
                                        {row.errors.map((error) => (
                                          <p key={error} className="text-xs text-destructive">{error}</p>
                                        ))}
                                      </div>
                                    </TableCell>
                                  </TableRow>
                                ))}
                              </TableBody>
                            </Table>
                          </ScrollArea>
                        </>
                      )}
                    </div>
                  )}

                  {importError && (
                    <div className="flex items-start gap-2 rounded-md border border-destructive/50 bg-destructive/5 p-3 text-sm text-destructive" data-testid="alert-import-error">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>{importError}</span>
                    </div>
                  )}

                  <DialogFooter>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setIsImportOpen(false)}
                      data-testid="button-cancel-attendee-import"
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      onClick={handleImport}
                      disabled={validImportRows.length === 0 || importAttendees.isPending}
                      data-testid="button-confirm-attendee-import"
                    >
                      {importAttendees.isPending
                        ? "Importing..."
                        : `Import ${validImportRows.length} attendee${validImportRows.length !== 1 ? "s" : ""}`}
                    </Button>
                  </DialogFooter>
                </>
              )}
            </DialogContent>
          </Dialog>

          <Dialog
            open={isAddOpen}
            onOpenChange={(open) => {
              setIsAddOpen(open);
              if (!open) setCreateError(null);
            }}
          >
            <DialogTrigger asChild>
              <Button disabled={activeCircleId === null} data-testid="button-open-add-attendee">
                <Plus className="mr-2 h-4 w-4" />
                Add Attendee
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Add Attendee</DialogTitle>
                <DialogDescription>
                  {activeCircle
                    ? `This attendee will be added to ${activeCircle.name}.`
                    : "Select a Hub before adding an attendee."}
                </DialogDescription>
              </DialogHeader>
              <form onSubmit={handleCreate} className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="attendee-name">Name</Label>
                  <Input id="attendee-name" name="name" required autoComplete="name" data-testid="input-attendee-name" />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="attendee-email">Email</Label>
                  <Input id="attendee-email" name="email" type="email" required autoComplete="email" data-testid="input-attendee-email" />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="attendee-company">Company <span className="text-muted-foreground">(optional)</span></Label>
                  <Input id="attendee-company" name="company" autoComplete="organization" data-testid="input-attendee-company" />
                </div>
                {createError && (
                  <p role="alert" className="text-sm text-destructive" data-testid="alert-create-attendee-error">{createError}</p>
                )}
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setIsAddOpen(false)} data-testid="button-cancel-add-attendee">
                    Cancel
                  </Button>
                  <Button type="submit" disabled={createAttendee.isPending} data-testid="button-submit-add-attendee">
                    {createAttendee.isPending ? "Adding..." : "Add Attendee"}
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        </div>
      </div>

      {isLoading ? (
        <div className="space-y-4">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-24 bg-muted animate-pulse rounded-lg" />
          ))}
        </div>
      ) : attendees.length === 0 ? (
        <div className="text-center py-16 border rounded-lg bg-gray-50/50">
          <Users className="mx-auto h-12 w-12 text-gray-300 mb-4" />
          <p className="text-gray-500">No attendees yet.</p>
        </div>
      ) : rsvpMeeting ? (
        <div className="space-y-6">
          <section className="space-y-3" data-testid="section-attendees-attending">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-5 w-5 text-green-600" />
                <h2 className="text-lg font-semibold tracking-tight">Attending</h2>
                <Badge className="bg-green-100 text-green-800 hover:bg-green-100">
                  {attendingAttendees.length}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                Confirmed for {format(new Date(rsvpMeeting.date), "EEEE, MMM d, yyyy")}
              </p>
            </div>

            {attendingAttendees.length === 0 ? (
              <div className="rounded-lg border border-dashed bg-muted/20 px-4 py-6 text-center text-sm text-muted-foreground">
                No attendees have confirmed attendance for this meeting yet.
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                {attendingAttendees.map(renderAttendeeCard)}
              </div>
            )}
          </section>

          <section className="border-t pt-6 space-y-3" data-testid="section-attendees-not-attending">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Clock className="h-5 w-5 text-amber-600" />
                <h2 className="text-lg font-semibold tracking-tight">Not Yet Responded or Declined</h2>
                <Badge variant="secondary">{awaitingOrDeclinedAttendees.length}</Badge>
                <span className="text-xs text-muted-foreground">
                  {awaitingCount} no response · {declinedCount} declined
                </span>
              </div>
            </div>

            {awaitingOrDeclinedAttendees.length === 0 ? (
              <div className="rounded-lg border border-dashed bg-muted/20 px-4 py-6 text-center text-sm text-muted-foreground">
                Everyone in this hub has confirmed attendance.
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                {awaitingOrDeclinedAttendees.map(renderAttendeeCard)}
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
          {attendees.map(renderAttendeeCard)}
        </div>
      )}

      {!isRecurring && oneOffEventMeeting && (
        <div className="pt-8 border-t space-y-4">
          <div className="space-y-1">
            <h2 className="text-2xl font-bold tracking-tight">Email delivery audit</h2>
            <p className="text-sm text-muted-foreground">
              One-Off event on {format(new Date(oneOffEventMeeting.date), "MMM d, yyyy")}. Times are shown in New Zealand time.
            </p>
          </div>
          <div className="rounded-md border overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Attendee</TableHead>
                  <TableHead>Email status</TableHead>
                  <TableHead>Latest successful email</TableHead>
                  <TableHead>Reminders</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {attendees.map((attendee) => {
                  const delivery = oneOffInviteeByAttendeeId.get(attendee.id);
                  const wasEmailed = Boolean(delivery?.invitationSentAt);
                  const reminderCount = Math.max(0, (delivery?.invitationSendCount ?? 0) - 1);
                  return (
                    <TableRow key={attendee.id}>
                      <TableCell>
                        <div className="font-medium">{attendee.name}</div>
                        <div className="text-xs text-muted-foreground">{attendee.email}</div>
                      </TableCell>
                      <TableCell>
                        <Badge
                          className={wasEmailed
                            ? "bg-green-100 text-green-800 hover:bg-green-100"
                            : "bg-red-100 text-red-800 hover:bg-red-100"}
                        >
                          {wasEmailed ? "Emailed" : "Not sent"}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        {delivery?.invitationSentAt ? formatNzDateTime(delivery.invitationSentAt) : "—"}
                      </TableCell>
                      <TableCell>{reminderCount > 0 ? `${reminderCount} sent` : "None"}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {/* Registrations Section */}
      {isRecurring && activeCircleId !== null && (
        <div className="pt-8 border-t space-y-6">
          <div className="space-y-1">
            <h2 className="text-2xl font-bold tracking-tight">Public Registrations</h2>
            <p className="text-muted-foreground text-sm max-w-3xl">
              Pending registrations automatically become attendees when a new meeting is created. For meetings that already exist, use Add to meeting to promote and invite someone directly. No login links are sent from registration.
            </p>
          </div>

          {isLoadingRegistrations ? (
            <div className="space-y-4">
              {[1, 2].map((i) => (
                <div key={i} className="h-20 bg-muted animate-pulse rounded-lg" />
              ))}
            </div>
          ) : pendingRegistrations.length === 0 ? (
            <div className="text-center py-10 border rounded-lg bg-gray-50/50">
              <ClipboardList className="mx-auto h-8 w-8 text-gray-300 mb-3" />
              <p className="text-sm text-gray-500">No pending public registrations.</p>
            </div>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2">
              {pendingRegistrations.map((r) => (
                <Card key={r.id} data-testid={`card-registration-${r.id}`}>
                    <CardContent className="p-4 space-y-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold truncate" data-testid={`text-registration-name-${r.id}`}>{r.name}</p>
                          <p className="text-xs text-muted-foreground truncate" data-testid={`text-registration-email-${r.id}`}>{r.email}</p>
                        </div>
                        <Badge variant="default" className="shrink-0 text-[10px]">
                          Pending
                        </Badge>
                      </div>
                      {r.company && <p className="text-xs text-muted-foreground truncate">{r.company}</p>}
                      <div className="flex items-center justify-between gap-2 border-t pt-3 mt-2">
                        <p className="text-[11px] text-muted-foreground">
                          {format(new Date(r.createdAt), "MMM d, yyyy")}
                        </p>
                        <div className="flex items-center gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2 text-xs"
                            onClick={() => openAddRegistration(r.id)}
                            disabled={isLoadingMeetings || meetings.length === 0}
                            title={meetings.length === 0 ? "Create a meeting first" : undefined}
                            data-testid={`button-add-registration-to-meeting-${r.id}`}
                          >
                            <CalendarPlus className="mr-1.5 h-3.5 w-3.5" />
                            Add to meeting
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 text-destructive hover:bg-destructive/10 hover:text-destructive px-2 text-xs"
                            onClick={() => setDeleteRegistrationTarget(r.id)}
                            data-testid={`button-delete-registration-${r.id}`}
                          >
                            Delete
                          </Button>
                        </div>
                      </div>
                      {meetings.length === 0 && !isLoadingMeetings && (
                        <p className="text-[11px] text-muted-foreground">Create a meeting before adding this person.</p>
                      )}
                    </CardContent>
                  </Card>
              ))}
            </div>
          )}
        </div>
      )}

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleteAttendee.isPending) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete attendee?</DialogTitle>
            <DialogDescription>
              This permanently removes {deleteTarget?.name ?? "this attendee"} from {activeCircle?.name ?? "this Hub"}{" "}
              and deletes their Hub activity, including goals, survey responses, invitations, and meeting RSVP records.
              This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          {deleteError && (
            <p role="alert" className="text-sm text-destructive" data-testid="alert-delete-attendee-error">
              {deleteError}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDeleteTarget(null)}
              disabled={deleteAttendee.isPending}
              data-testid="button-cancel-delete-attendee"
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleDelete}
              disabled={deleteAttendee.isPending}
              data-testid="button-confirm-delete-attendee"
            >
              {deleteAttendee.isPending ? "Deleting..." : "Delete attendee"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={deleteRegistrationTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleteRegistration.isPending) {
            setDeleteRegistrationTarget(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete registration?</DialogTitle>
            <DialogDescription>
              This removes the public registration record. If the user has already been promoted to an attendee, their attendee record is unaffected. This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDeleteRegistrationTarget(null)}
              disabled={deleteRegistration.isPending}
              data-testid="button-cancel-delete-registration"
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleDeleteRegistration}
              disabled={deleteRegistration.isPending}
              data-testid="button-confirm-delete-registration"
            >
              {deleteRegistration.isPending ? "Deleting..." : "Delete"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={registrationToAdd !== null}
        onOpenChange={(open) => {
          if (!open) closeAddRegistration();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add registration to a meeting</DialogTitle>
            <DialogDescription>
              Promote {registrations.find((registration) => registration.id === registrationToAdd)?.name ?? "this person"} to the Hub and send the selected meeting invitation.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {isLoadingMeetings ? (
              <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading meetings...
              </div>
            ) : meetings.length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">
                There are no meetings in this Hub yet. Create a meeting first, then return here to add this registration.
              </p>
            ) : (
              <div className="space-y-2">
                <Label htmlFor="registration-meeting">Meeting</Label>
                <select
                  id="registration-meeting"
                  value={selectedMeetingId}
                  onChange={(event) => setSelectedMeetingId(event.target.value)}
                  className="w-full rounded-md border px-3 py-2 text-sm"
                  disabled={addRegistrationToMeeting.isPending}
                  data-testid="select-registration-meeting"
                >
                  <option value="">Choose a meeting...</option>
                  {[...meetings]
                    .sort((first, second) => new Date(second.date).getTime() - new Date(first.date).getTime())
                    .map((meeting) => (
                      <option key={meeting.id} value={meeting.id}>
                        {format(new Date(meeting.date), "MMMM d, yyyy")}
                      </option>
                    ))}
                </select>
                <p className="text-xs text-muted-foreground">
                  This also sends the normal personalized RSVP email and calendar invite. If delivery fails, you can try again.
                </p>
              </div>
            )}
            {addRegistrationError && (
              <p role="alert" className="text-sm text-destructive" data-testid="alert-add-registration-error">
                {addRegistrationError}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={closeAddRegistration}
              disabled={addRegistrationToMeeting.isPending}
              data-testid="button-cancel-add-registration"
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={handleAddRegistrationToMeeting}
              disabled={addRegistrationToMeeting.isPending || !selectedMeetingId || meetings.length === 0}
              data-testid="button-confirm-add-registration"
            >
              {addRegistrationToMeeting.isPending ? "Adding..." : "Add and send invitation"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}