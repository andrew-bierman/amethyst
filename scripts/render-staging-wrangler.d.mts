export interface StagingConfigValues {
  AMETHYST_D1_DATABASE_ID?: string;
  AMETHYST_D1_DATABASE_NAME?: string;
  BETTER_AUTH_URL?: string;
  AUTH_EMAIL_FROM?: string;
  AMETHYST_APP_URL?: string;
  AUTH_BETA_OWNER_EMAILS?: string;
  WRITE_ENABLED?: string;
  MINTING_ENABLED?: string;
  REALTIME_ENABLED?: string;
}

export interface WranglerConfig {
  name?: string;
  env?: {
    staging?: {
      name?: string;
      vars?: Record<string, string>;
      d1_databases?: Array<Record<string, string>>;
    };
  };
}

export function buildStagingConfig(
  baseConfig: WranglerConfig,
  values: StagingConfigValues,
): WranglerConfig;
