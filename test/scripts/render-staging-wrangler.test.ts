import { describe, expect, it } from "vitest";
import { buildStagingConfig } from "../../scripts/render-staging-wrangler.mjs";

const baseConfig = () => ({
  name: "amethyst",
  env: { staging: { name: "amethyst-staging", vars: { AMETHYST_ENV: "staging" } } },
});

const values = {
  AMETHYST_D1_DATABASE_ID: "12345678-1234-1234-1234-123456789abc",
  BETTER_AUTH_URL: "https://api.example.com/",
  AUTH_EMAIL_FROM: "Amethyst <auth@example.com>",
  AMETHYST_APP_URL: "https://app.example.com/invites",
  AUTH_BETA_OWNER_EMAILS: "owner@example.com,second@example.com",
  WRITE_ENABLED: "true",
  MINTING_ENABLED: "true",
  REALTIME_ENABLED: "true",
};

describe("staging Wrangler config renderer", () => {
  it("injects account-specific D1 and public auth configuration", () => {
    const config = buildStagingConfig(baseConfig(), values);

    expect(config.env?.staging?.d1_databases).toEqual([
      {
        binding: "AUTH_DB",
        database_name: "amethyst-auth-staging",
        database_id: values.AMETHYST_D1_DATABASE_ID,
        migrations_dir: "migrations",
      },
    ]);
    expect(config.env?.staging?.vars).toMatchObject({
      BETTER_AUTH_URL: "https://api.example.com",
      AMETHYST_APP_URL: "https://app.example.com",
      WRITE_ENABLED: "true",
      MINTING_ENABLED: "true",
      REALTIME_ENABLED: "true",
    });
  });

  it("fails closed when deployment inputs are absent or malformed", () => {
    expect(() => buildStagingConfig(baseConfig(), { ...values, BETTER_AUTH_URL: "" })).toThrow(
      "Missing staging configuration: BETTER_AUTH_URL",
    );
    expect(() =>
      buildStagingConfig(baseConfig(), { ...values, AMETHYST_D1_DATABASE_ID: "not-a-uuid" }),
    ).toThrow("AMETHYST_D1_DATABASE_ID must be a D1 UUID");
    expect(() =>
      buildStagingConfig(baseConfig(), { ...values, AMETHYST_APP_URL: "http://app.test" }),
    ).toThrow("Staging auth and application URLs must use HTTPS");
    expect(() => buildStagingConfig(baseConfig(), { ...values, WRITE_ENABLED: "yes" })).toThrow(
      "WRITE_ENABLED must be exactly true or false",
    );
  });
});
