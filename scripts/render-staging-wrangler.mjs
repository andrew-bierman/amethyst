import { readFile, writeFile } from "node:fs/promises";
import process from "node:process";
import JSON5 from "json5";

const REQUIRED_VALUES = [
  "AMETHYST_D1_DATABASE_ID",
  "BETTER_AUTH_URL",
  "AUTH_EMAIL_FROM",
  "AMETHYST_APP_URL",
  "AUTH_BETA_OWNER_EMAILS",
  "WRITE_ENABLED",
  "MINTING_ENABLED",
  "REALTIME_ENABLED",
];

export function buildStagingConfig(baseConfig, values) {
  const missing = REQUIRED_VALUES.filter((name) => !values[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing staging configuration: ${missing.join(", ")}`);
  }

  const databaseId = values.AMETHYST_D1_DATABASE_ID.trim();
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(databaseId)) {
    throw new Error("AMETHYST_D1_DATABASE_ID must be a D1 UUID");
  }

  const staging = baseConfig.env?.staging;
  if (!staging) throw new Error("wrangler.jsonc does not define env.staging");

  for (const name of ["WRITE_ENABLED", "MINTING_ENABLED", "REALTIME_ENABLED"]) {
    if (!["true", "false"].includes(values[name])) {
      throw new Error(`${name} must be exactly true or false`);
    }
  }

  const betterAuthUrl = new URL(values.BETTER_AUTH_URL);
  const applicationUrl = new URL(values.AMETHYST_APP_URL);
  if (betterAuthUrl.protocol !== "https:" || applicationUrl.protocol !== "https:") {
    throw new Error("Staging auth and application URLs must use HTTPS");
  }

  staging.vars = {
    ...staging.vars,
    BETTER_AUTH_URL: betterAuthUrl.toString().replace(/\/$/, ""),
    AUTH_EMAIL_FROM: values.AUTH_EMAIL_FROM.trim(),
    AMETHYST_APP_URL: applicationUrl.origin,
    AUTH_BETA_OWNER_EMAILS: values.AUTH_BETA_OWNER_EMAILS.trim(),
    WRITE_ENABLED: values.WRITE_ENABLED,
    MINTING_ENABLED: values.MINTING_ENABLED,
    REALTIME_ENABLED: values.REALTIME_ENABLED,
  };
  staging.d1_databases = [
    {
      binding: "AUTH_DB",
      database_name: values.AMETHYST_D1_DATABASE_NAME?.trim() || "amethyst-auth-staging",
      database_id: databaseId,
      migrations_dir: "migrations",
    },
  ];

  return baseConfig;
}

async function main() {
  const outputPath = process.argv[2];
  if (!outputPath) throw new Error("Usage: render-staging-wrangler.mjs <output-path>");

  const source = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const config = buildStagingConfig(JSON5.parse(source), process.env);
  await writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(`Rendered staging Wrangler configuration to ${outputPath}\n`);
}

if (import.meta.main) {
  await main();
}
