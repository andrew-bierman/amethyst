-- Durable tenant-and-actor invitation quotas prevent a compromised tenant
-- administrator from using Amethyst as an unbounded email sender.
create table "invitationQuota" (
  "key" text not null primary key,
  "organizationId" text not null references "organization" ("id") on delete cascade,
  "actorId" text not null,
  "windowStart" integer not null,
  "count" integer not null,
  "updatedAt" integer not null
);

create index "invitationQuota_updatedAt_idx" on "invitationQuota" ("updatedAt");
