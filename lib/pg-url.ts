// Neon connection strings use sslmode=require. The pg library treats that as
// verify-full today but will weaken it in its next major version, and warns.
// Asking for verify-full keeps today's behavior and silences the warning.
export function verifyFullSsl(connectionString: string): string {
  const url = new URL(connectionString);
  const mode = url.searchParams.get("sslmode");
  if (mode === "prefer" || mode === "require" || mode === "verify-ca") {
    url.searchParams.set("sslmode", "verify-full");
  }
  return url.toString();
}
