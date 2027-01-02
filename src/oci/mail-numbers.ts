import { DefaultRequestSigner } from 'oci-common';
import { ociAuth } from './oci-auth';

export type MailNumbers = { accepted: number; relayed: number; hardBounced: number; softBounced: number; suppressed: number; complaints: number };
const NAMES: Record<keyof MailNumbers, string> = { accepted: 'EmailsAccepted', relayed: 'EmailsRelayed', hardBounced: 'EmailsHardBounced', softBounced: 'EmailsSoftBounced', suppressed: 'EmailsSuppressed', complaints: 'EmailComplaints' };

/**
 * What Oracle's mail service counted between two full hours. Needs OCI_EMAIL_COMPARTMENT_ID and the right to read the
 * metrics of oci_emaildelivery (this pod's workload identity). Null where that isn't set up.
 */
export async function mailNumbers(from: Date, to: Date): Promise<MailNumbers | null> {
  const compartment = process.env.OCI_EMAIL_COMPARTMENT_ID?.trim(), region = process.env.OCI_REGION ?? 'ap-mumbai-1';
  if (!compartment || (!process.env.OCI_RESOURCE_PRINCIPAL_VERSION && (process.env.OCI_AUTH ?? 'workload') === 'workload')) return null;
  const signer = new DefaultRequestSigner(await ociAuth());
  const uri = `https://telemetry.${region}.oraclecloud.com/20180401/metrics/actions/summarizeMetricsData?compartmentId=${encodeURIComponent(compartment)}`;
  const count = async (name: string) => {
    // a point in time stands for the hour that ends there
    const body = JSON.stringify({ namespace: 'oci_emaildelivery', query: `${name}[1h].grouping().sum()`, startTime: new Date(from.getTime() + 1).toISOString(), endTime: new Date(to.getTime() + 1).toISOString(), resolution: '1h' });
    const headers = new Headers({ 'content-type': 'application/json' });
    await signer.signHttpRequest({ uri, method: 'POST', headers, body });
    headers.delete('host');
    headers.delete('content-length');
    const res = await fetch(uri, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Oracle's mail numbers: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const series = (await res.json()) as { aggregatedDatapoints?: { value: number }[] }[];
    return Math.round(series.flatMap((s) => s.aggregatedDatapoints ?? []).reduce((n, p) => n + p.value, 0));
  };
  return Object.fromEntries(await Promise.all(Object.entries(NAMES).map(async ([k, name]) => [k, await count(name)]))) as MailNumbers;
}
