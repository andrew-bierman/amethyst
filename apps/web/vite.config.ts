import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const deploymentTargets = {
  production: { name: "amethyst-web-production", service: "amethyst-production" },
  staging: { name: "amethyst-web-staging", service: "amethyst-staging" },
} as const;

export default defineConfig(({ mode }) => {
  const target = deploymentTargets[mode as keyof typeof deploymentTargets];

  return {
    plugins: [
      cloudflare({
        viteEnvironment: { name: "ssr" },
        ...(target
          ? {
              config: (config) => {
                config.name = target.name;
                config.services = [{ binding: "AMETHYST_API", service: target.service }];
              },
            }
          : {}),
      }),
      tanstackStart(),
      react(),
    ],
  };
});
