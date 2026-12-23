import { MAX_MESSAGE_BODY_BYTES } from "@gond/shared";
import type { NextConfig } from "next";
import { env } from "./lib/env";

const devOrigins = (env("DEV_ORIGINS") ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  output: env("STANDALONE") ? "standalone" : undefined,
  allowedDevOrigins: devOrigins,
  poweredByHeader: false,
  transpilePackages: ["@gond/shared"],
  experimental: {
    proxyClientMaxBodySize: MAX_MESSAGE_BODY_BYTES,
    proxyTimeout: 120_000,
    optimizePackageImports: ["lucide-react"],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
