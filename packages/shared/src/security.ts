import type { z } from "zod";
import type { securitySettingsPatchSchema } from "./schemas.ts";

export type SecuritySettings = {
  mailPrivacy: boolean;
  hideHiddenEmailText: boolean;
  updatedAt: string | null;
};

export type SecuritySettingsPatch = z.infer<typeof securitySettingsPatchSchema>;

export type SecurityEvent = {
  id: string;
  botId: string | null;
  threadId: string | null;
  category: "mail_privacy";
  tool: string | null;
  source: string | null;
  verdict: "withheld";
  reason: string;
  createdAt: string;
};
