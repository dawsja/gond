import { fokusSecrets } from "../fokus.ts";
import { ensureDatabase } from "../db/init.ts";
import { heldLoginValues } from "../logins.ts";
import { createRedactor } from "../redact.ts";
import { decryptSecret, derivedAuthSecret } from "../secrets.ts";
import type { SealedField } from "./details.ts";
import { cardNumberForms } from "./secrets.ts";
import { shoppingCardValues } from "./shopping.ts";
import { threadOwner } from "./threads.ts";

export function artifactRedactor(userId: string) {
  const db = ensureDatabase();
  const values = [...fokusSecrets(userId), derivedAuthSecret(), process.env.GOND_BOX_TOKEN, process.env.COMPOSIO_API_KEY, process.env.GOND_MCP_CLIENT_SECRET, process.env.GOND_SECRET_KEY, process.env.BETTER_AUTH_SECRET, process.env.GOND_SETUP_TOKEN];
  const oidc = db.query("SELECT json_extract(oidc, '$.clientSecret') AS secret FROM gond_settings WHERE id = 1").get() as { secret: string | null } | null;
  if (oidc?.secret) values.push(decryptSecret(oidc.secret));
  const credentials = db.query(`
    SELECT value, card FROM gond_secrets WHERE user_id = ?1
    UNION ALL SELECT api_key, NULL FROM gond_composio_keys WHERE user_id = ?1
    UNION ALL SELECT api_key, NULL FROM gond_providers WHERE user_id = ?1
  `).all(userId) as { value: string; card: string | null }[];
  for (const item of credentials) {
    const value = decryptSecret(item.value);
    if (item.card) values.push(...cardNumberForms(JSON.parse(value).number));
    else values.push(value);
  }
  const privateRows = db.query("SELECT fields FROM gond_details WHERE user_id = ?").all(userId) as { fields: string }[];
  for (const row of privateRows) {
    const fields: SealedField[] = JSON.parse(decryptSecret(row.fields));
    for (const field of fields) if (field.private) values.push(field.value);
  }
  const services = db.query(`
    SELECT proxy_token, oauth FROM gond_providers WHERE user_id = ?1
    UNION ALL SELECT '', oauth FROM gond_fokus WHERE user_id = ?1
    UNION ALL SELECT proxy_token, oauth FROM gond_mcp_servers WHERE user_id = ?1
  `).all(userId) as { proxy_token: string; oauth: string | null }[];
  for (const row of services) {
    values.push(row.proxy_token);
    if (!row.oauth) continue;
    const oauth = JSON.parse(decryptSecret(row.oauth));
    values.push(oauth.accessToken, oauth.refreshToken, oauth.idToken, oauth.clientSecret);
  }
  const held = [...heldLoginValues((id) => threadOwner(id) === userId), ...shoppingCardValues(userId)];
  for (const value of held) values.push(value, ...cardNumberForms(value));
  return createRedactor(values, Infinity, { short: 3 });
}
