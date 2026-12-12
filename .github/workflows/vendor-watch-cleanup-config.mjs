const required = (environment, name) => {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`${name} is not configured.`);
  return value;
};

export function loadCleanupConfig(environment = process.env) {
  const provisionerBase = required(environment, "PROVISIONER_URL");
  let provisioner;
  try {
    provisioner = new URL(provisionerBase);
  } catch {
    throw new Error("PROVISIONER_URL is invalid.");
  }

  const provisionerHost = provisioner.hostname.toLowerCase();
  if (
    provisioner.protocol !== "https:" ||
    provisioner.username ||
    provisioner.password ||
    provisioner.search ||
    provisioner.hash ||
    (!provisionerHost.endsWith(".replit.dev") &&
      !provisionerHost.endsWith(".replit.app") &&
      !provisionerHost.endsWith(".repl.co"))
  ) {
    throw new Error(
      "PROVISIONER_URL must be a credential-free HTTPS Replit URL.",
    );
  }

  const provisionerToken = required(environment, "PROVISIONER_TOKEN");
  const purpose = required(environment, "LEASE_PURPOSE");
  const ttlSeconds = Number(required(environment, "LEASE_TTL_SECONDS"));
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error("LEASE_TTL_SECONDS must be a positive integer.");
  }

  const maxAttempts = Number(
    required(environment, "PREVIEW_LEASE_CLEANUP_MAX_ATTEMPTS"),
  );
  const retryDelayMs = Number(
    required(environment, "PREVIEW_LEASE_CLEANUP_RETRY_DELAY_MS"),
  );
  if (
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts <= 0 ||
    !Number.isSafeInteger(retryDelayMs) ||
    retryDelayMs <= 0
  ) {
    throw new Error("Preview lease cleanup retry policy is invalid.");
  }

  return {
    provisioner,
    provisionerHost,
    provisionerToken,
    purpose,
    ttlSeconds,
    maxAttempts,
    retryDelayMs,
  };
}
