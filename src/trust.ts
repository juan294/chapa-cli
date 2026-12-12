export const CA_SETUP = "For a private CA, set NODE_EXTRA_CA_CERTS to your organization's trusted PEM file before starting a new Chapa process.";
const DISABLED_TLS = "TLS verification is disabled. Unset NODE_TLS_REJECT_UNAUTHORIZED and retry. " + CA_SETUP;

export class TlsUsageError extends Error {}

/** Check the target before building authorization headers or launching a child. */
export function serverTrustError(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "Invalid server URL.";
  }

  if (parsed.username || parsed.password) return "Remove credentials from the server URL.";
  if (parsed.protocol === "https:") {
    return process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ? DISABLED_TLS : undefined;
  }

  const host = parsed.hostname;
  const local = host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]";
  if (parsed.protocol === "http:" && local) return undefined;
  return "--server must use HTTPS. Chapa refuses non-HTTPS connections except to loopback addresses such as http://localhost for local development.";
}

/** A base URL is printed and extended with API paths, so it must not include request parameters. */
export function assertTrustedServer(serverUrl: string): void {
  const issue = serverTrustError(serverUrl);
  if (issue) throw new TlsUsageError(issue);
  if (/[?#]/.test(serverUrl)) throw new TlsUsageError("Remove the query or fragment from the server URL.");
}

/** Only print a known reason, never a peer-provided name or a raw error chain. */
export function tlsGuidance(chain: string): string | undefined {
  if (/ERR_TLS_CERT_ALTNAME_INVALID|does not match certificate/i.test(chain)) {
    return "TLS certificate hostname mismatch. Check the server address and ask the operator to correct the certificate. " + CA_SETUP;
  }
  if (/CERT_HAS_EXPIRED|certificate has expired/i.test(chain)) {
    return "TLS certificate has expired. Check the clock and ask the operator to renew the certificate. " + CA_SETUP;
  }
  if (/SELF_SIGNED_CERT|self-signed certificate/i.test(chain)) {
    return "TLS verification failed for a self-signed certificate. " + CA_SETUP;
  }
  if (/UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERTIFICATE_VERIFY_FAILED|CERT_UNTRUSTED|CERT_NOT_YET_VALID|CERT_REVOKED|unable to verify|certificate verify failed/i.test(chain)) {
    return "TLS certificate verification failed. Check the server certificate chain. " + CA_SETUP;
  }
}
