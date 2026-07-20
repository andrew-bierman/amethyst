-- Better Auth rate-limit state uses D1 so enforcement is shared across Worker
-- isolates and atomic under concurrent requests.
create table "rateLimit" (
  "id" text not null primary key,
  "key" text not null unique,
  "count" integer not null,
  "lastRequest" integer not null
);
