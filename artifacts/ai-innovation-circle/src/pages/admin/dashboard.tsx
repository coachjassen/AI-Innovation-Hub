import {
  useGetAdminDashboard,
  getGetAdminDashboardQueryKey,
  useListAdminAccounts,
  getListAdminAccountsQueryKey,
  useListAttendees,
  getListAttendeesQueryKey,
} from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Users, Calendar, Target, UserPlus, TrendingUp, Activity, UserCog, Mail } from "lucide-react";
import { format } from "date-fns";
import { useActiveCircle } from "@/contexts/CircleContext";
import { OneOffDashboard } from "./one-off-dashboard";
import { HubWorkflowGuide, type WorkflowStep } from "@/components/HubWorkflowGuide";

export default function AdminDashboard() {
  const { activeCircleId, circles } = useActiveCircle();
  const activeCircle = circles.find((c) => c.id === activeCircleId);
  const isOneOffHub = activeCircle?.cadence === "one-off";

  const params = activeCircleId !== null && !isOneOffHub ? { circleId: activeCircleId } : undefined;
  const { data, isLoading } = useGetAdminDashboard(params, {
    query: { enabled: activeCircleId !== null && !isOneOffHub, queryKey: getGetAdminDashboardQueryKey(params) },
  });
  const { data: adminAccounts = [], isLoading: adminsLoading } = useListAdminAccounts({
    query: { enabled: activeCircleId !== null && !isOneOffHub, queryKey: getListAdminAccountsQueryKey() },
  });
  const { data: attendees = [], isLoading: attendeesLoading } = useListAttendees(params, {
    query: { enabled: activeCircleId !== null && !isOneOffHub, queryKey: getListAttendeesQueryKey(params) },
  });

  if (isOneOffHub && activeCircle) {
    return <OneOffDashboard activeCircle={activeCircle} />;
  }

  if (isLoading) {
    return (
      <div className="p-8 max-w-6xl mx-auto space-y-6">
        <div className="h-8 w-48 bg-muted animate-pulse rounded" />
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-32 bg-muted animate-pulse rounded-lg" />
          ))}
        </div>
      </div>
    );
  }

  const stats = [
    { label: "Total Attendees", value: data?.totalAttendees ?? 0, icon: Users, color: "text-blue-600" },
    { label: "Meetings Held", value: data?.totalMeetings ?? 0, icon: Calendar, color: "text-purple-600" },
    { label: "Total Goals", value: data?.totalGoals ?? 0, icon: Target, color: "text-orange-600" },
    { label: "Pending Invites", value: data?.pendingInvites ?? 0, icon: UserPlus, color: "text-amber-600" },
  ];

  const goalsByStatus = data?.goalsByStatus;
  const hubAdmins = adminAccounts.filter((account) => account.circleId === activeCircle?.id);
  const memberAttendees = attendees.filter((attendee) => attendee.role !== "admin");
  const totalMeetings = data?.totalMeetings ?? 0;
  const totalGoals = data?.totalGoals ?? 0;

  const workflowSteps: WorkflowStep[] = [
    {
      id: "assign-admin",
      title: "Assign a Hub administrator",
      description: "Give the Hub facilitator administrator access so they can manage meetings, attendees, and communications.",
      statusText:
        hubAdmins.length > 0
          ? `${hubAdmins.length} administrator${hubAdmins.length === 1 ? "" : "s"} assigned to this Hub`
          : "No administrator assigned to this Hub yet",
      completed: hubAdmins.length > 0,
      actionLabel: hubAdmins.length > 0 ? "Manage Administrators" : "Add Administrator",
      href: "/admin/accounts",
      icon: UserCog,
    },
    {
      id: "add-attendees",
      title: "Add attendees",
      description: "Add members individually, import a CSV list, or share a registration link to build the Hub roster.",
      statusText:
        memberAttendees.length > 0
          ? `${memberAttendees.length} attendee${memberAttendees.length === 1 ? "" : "s"} enrolled`
          : "No attendees added yet",
      completed: memberAttendees.length > 0,
      actionLabel: memberAttendees.length > 0 ? "Manage Attendees" : "Add Attendees",
      href: "/admin/attendees",
      icon: Users,
    },
    {
      id: "schedule-meeting",
      title: "Schedule your first meeting & agenda",
      description: "Create an upcoming meeting with the date, time, notes, and agenda topics so attendees know what to expect.",
      statusText:
        totalMeetings > 0
          ? `${totalMeetings} meeting${totalMeetings === 1 ? "" : "s"} scheduled`
          : "No meetings scheduled yet",
      completed: totalMeetings > 0,
      actionLabel: totalMeetings > 0 ? "Manage Meetings" : "Schedule Meeting",
      href: "/admin/meetings",
      icon: Calendar,
    },
    {
      id: "send-reminders",
      title: "Send meeting reminders & surveys",
      description: "Send pre-meeting reminders with open goals before the session and post-meeting feedback surveys afterwards.",
      statusText:
        totalMeetings > 0
          ? "Ready to trigger reminders or feedback surveys from Email Triggers"
          : "Schedule a meeting first, then send reminders from Email Triggers",
      completed: false,
      manualToggleable: true,
      actionLabel: "Open Email Triggers",
      href: "/admin/email",
      icon: Mail,
    },
    {
      id: "review-goals",
      title: "Review attendee goals",
      description: "Track member commitments between sessions and review progress together at each meeting.",
      statusText:
        totalGoals > 0
          ? `${totalGoals} goal${totalGoals === 1 ? "" : "s"} tracked across this Hub`
          : "No attendee goals recorded yet",
      completed: totalGoals > 0,
      actionLabel: "View Goals",
      href: "/admin/goals",
      icon: Target,
    },
  ];

  return (
    <div className="p-8 max-w-6xl mx-auto space-y-8">
      <div>
        <h1 className="text-3xl font-bold tracking-tight text-gradient w-fit">
          {activeCircle?.name ?? "Dashboard"}
        </h1>
        <p className="text-muted-foreground mt-2">
          {activeCircle
            ? "Dashboard overview for this Innovation Hub."
            : "Select a hub to see its overview."}
        </p>
      </div>

      {activeCircle && (
        <HubWorkflowGuide
          hubId={activeCircle.id}
          hubName={activeCircle.name}
          hubTypeLabel="Recurring Hub"
          steps={workflowSteps}
          isLoading={adminsLoading || attendeesLoading}
        />
      )}

      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        {stats.map((stat) => (
          <Card key={stat.label} className="card-accent hover-lift shadow-brand overflow-hidden">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
                <span className={`flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 ${stat.color}`}>
                  <stat.icon className="h-4 w-4" />
                </span>
                {stat.label}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className={`text-3xl font-bold ${stat.color}`}>{stat.value}</div>
            </CardContent>
          </Card>
        ))}
      </div>

      {goalsByStatus && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <TrendingUp className="h-5 w-5" />
              Goal Progress
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-6">
              <div className="text-center">
                <div className="text-2xl font-bold text-purple-600">{goalsByStatus.new}</div>
                <div className="text-sm text-muted-foreground mt-1">New</div>
              </div>
              <div className="text-center">
                <div className="text-2xl font-bold text-gray-400">{goalsByStatus.notStarted}</div>
                <div className="text-sm text-muted-foreground mt-1">Not Started</div>
              </div>
              <div className="text-center">
                <div className="text-2xl font-bold text-blue-600">{goalsByStatus.inProgress}</div>
                <div className="text-sm text-muted-foreground mt-1">In Progress</div>
              </div>
              <div className="text-center">
                <div className="text-2xl font-bold text-green-600">{goalsByStatus.completed}</div>
                <div className="text-sm text-muted-foreground mt-1">Completed</div>
              </div>
            </div>
            {data && data.totalGoals > 0 && (
              <div className="mt-6">
                <div className="flex rounded-full overflow-hidden h-3 bg-gray-100">
                  <div
                    className="bg-purple-500 transition-all"
                    style={{ width: `${((goalsByStatus.new ?? 0) / data.totalGoals) * 100}%` }}
                  />
                  <div
                    className="bg-gray-300 transition-all"
                    style={{ width: `${((goalsByStatus.notStarted ?? 0) / data.totalGoals) * 100}%` }}
                  />
                  <div
                    className="bg-blue-500 transition-all"
                    style={{ width: `${((goalsByStatus.inProgress ?? 0) / data.totalGoals) * 100}%` }}
                  />
                  <div
                    className="bg-green-500 transition-all"
                    style={{ width: `${((goalsByStatus.completed ?? 0) / data.totalGoals) * 100}%` }}
                  />
                </div>
                <div className="flex gap-4 mt-3 text-xs text-muted-foreground flex-wrap">
                  <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-purple-500 inline-block" />New</span>
                  <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-gray-300 inline-block" />Not Started</span>
                  <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-blue-500 inline-block" />In Progress</span>
                  <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-green-500 inline-block" />Completed</span>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Activity className="h-5 w-5" />
            Recent Activity
          </CardTitle>
        </CardHeader>
        <CardContent>
          {!data?.recentActivity?.length ? (
            <p className="text-muted-foreground text-sm">No recent activity.</p>
          ) : (
            <div className="space-y-3">
              {data.recentActivity.map((item, i) => (
                <div key={i} className="flex items-center justify-between py-2 border-b last:border-0">
                  <div>
                    <p className="text-sm font-medium">{item.description}</p>
                    {item.attendeeName && (
                      <p className="text-xs text-muted-foreground">{item.attendeeName}</p>
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground whitespace-nowrap ml-4">
                    {format(new Date(item.createdAt), "MMM d")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
