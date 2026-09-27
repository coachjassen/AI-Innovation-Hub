import { integer, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { circlesTable } from "./circles";
import { meetingsTable } from "./meetings";

export type AdminEmailCampaignRecipientStatus =
  | "pending"
  | "sending"
  | "sent"
  | "suppressed"
  | "failed"
  | "unconfirmed"
  | "skipped";

export const adminEmailCampaignsTable = pgTable(
  "admin_email_campaigns",
  {
    id: serial("id").primaryKey(),
    campaignKey: text("campaign_key").notNull(),
    campaignType: text("campaign_type").notNull(),
    circleId: integer("circle_id").references(() => circlesTable.id, { onDelete: "cascade" }).notNull(),
    meetingId: integer("meeting_id").references(() => meetingsTable.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("admin_email_campaigns_campaign_key_unique").on(table.campaignKey)],
);

export const adminEmailCampaignRecipientsTable = pgTable(
  "admin_email_campaign_recipients",
  {
    id: serial("id").primaryKey(),
    campaignId: integer("campaign_id")
      .references(() => adminEmailCampaignsTable.id, { onDelete: "cascade" })
      .notNull(),
    position: integer("position").notNull(),
    attendeeId: integer("attendee_id").notNull(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    status: text("status").$type<AdminEmailCampaignRecipientStatus>().notNull().default("pending"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("admin_email_campaign_recipients_campaign_position_unique").on(table.campaignId, table.position),
    uniqueIndex("admin_email_campaign_recipients_campaign_attendee_unique").on(table.campaignId, table.attendeeId),
  ],
);

export const insertAdminEmailCampaignSchema = createInsertSchema(adminEmailCampaignsTable).omit({
  id: true,
  createdAt: true,
});
export type InsertAdminEmailCampaign = z.infer<typeof insertAdminEmailCampaignSchema>;
export type AdminEmailCampaign = typeof adminEmailCampaignsTable.$inferSelect;
export type AdminEmailCampaignRecipient = typeof adminEmailCampaignRecipientsTable.$inferSelect;