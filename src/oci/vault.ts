import { Logger } from '@nestjs/common';
import { SecretsClient } from 'oci-secrets';
import { ociAuth, ociRegion } from './oci-auth';

/**
 * Load secrets from OCI Vault into process.env before the app reads its config.
 * OCI_VAULT_SECRETS is a JSON map of env var → secret OCID, e.g.
 *   {"RAZORPAY_KEY_SECRET":"ocid1.vaultsecret.oc1.ap-mumbai-1.aaa…","CLERK_SECRET_KEY":"ocid1.vaultsecret…"}
 * Authenticates with OCI_AUTH (OKE workload identity by default), so the pod holds no secrets itself.
 * Values already set in the environment win unless OCI_VAULT_OVERRIDE=true.
 */
export async function loadVaultSecrets() {
  const raw = process.env.OCI_VAULT_SECRETS?.trim();
  if (!raw) return;
  const log = new Logger('Vault');
  let map: Record<string, string>;
  try {
    map = JSON.parse(raw) as Record<string, string>;
  } catch {
    throw new Error('OCI_VAULT_SECRETS must be a JSON object of ENV_NAME → secret OCID');
  }

  const client = new SecretsClient({ authenticationDetailsProvider: await ociAuth() });
  client.region = ociRegion();
  const override = process.env.OCI_VAULT_OVERRIDE === 'true';

  const loaded = await Promise.all(
    Object.entries(map).map(async ([name, secretId]) => {
      if (process.env[name] && !override) return null;
      const { secretBundle } = await client.getSecretBundle({ secretId });
      const content = (secretBundle.secretBundleContent as { content?: string } | undefined)?.content;
      if (!content) throw new Error(`Vault secret for ${name} (${secretId}) is empty`);
      process.env[name] = Buffer.from(content, 'base64').toString('utf8');
      return name;
    }),
  );
  log.log(`Loaded ${loaded.filter(Boolean).length} secret(s) from OCI Vault: ${loaded.filter(Boolean).join(', ') || 'none (already set)'}`);
}
