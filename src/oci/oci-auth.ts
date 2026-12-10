import * as common from 'oci-common';

export type OciAuthMode = 'workload' | 'instance' | 'resource' | 'config';

let cached: Promise<common.AuthenticationDetailsProvider> | undefined;

/**
 * OCI SDK credentials without stored keys where possible:
 *   workload — OKE workload identity (pod's service account; needs OCI_RESOURCE_PRINCIPAL_VERSION=2.2 + region on the pod)
 *   instance — instance principal (VM / bare metal)
 *   resource — resource principal (OCI Functions, Container Instances)
 *   config   — ~/.oci/config API key (local development only)
 */
export function ociAuth(mode = (process.env.OCI_AUTH ?? 'workload') as OciAuthMode): Promise<common.AuthenticationDetailsProvider> {
  cached ??= (async () => {
    switch (mode) {
      case 'workload':
        return new common.OkeWorkloadIdentityAuthenticationDetailsProvider.OkeWorkloadIdentityAuthenticationDetailsProviderBuilder().build();
      case 'instance':
        return new common.InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
      case 'resource':
        return common.ResourcePrincipalAuthenticationDetailsProvider.builder();
      case 'config':
        return new common.ConfigFileAuthenticationDetailsProvider(process.env.OCI_CONFIG_FILE || undefined, process.env.OCI_PROFILE || undefined);
      default:
        throw new Error(`OCI_AUTH must be workload | instance | resource | config (got "${mode}")`);
    }
  })();
  return cached;
}

/** OCI region id for clients (workload identity doesn't carry one). */
export const ociRegion = () => common.Region.fromRegionId(process.env.OCI_REGION ?? 'ap-mumbai-1');
