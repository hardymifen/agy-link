/**
 * Recovery policy for in-flight RPC calls when the relay WebSocket drops.
 *
 * Defaults to "manual-confirm" (fail closed) for any mutating or unknown RPC
 * so prompts, approvals, cancellations, and session creations are never blindly
 * replayed after a transient disconnect.
 */
export type RpcRecoveryPolicy = "retry-read" | "manual-confirm";

const RETRYABLE_READS = new Set<string>([
  "device.info",
  "device.ping",
  "skills.list",
  "session.list",
  "session.history",
  "session.search",
  "brain.list",
  "brain.artifacts.list",
  "brain.artifacts.read",
  "brain.overview",
  "usage.get",
  "permission.list",
  "workspace.tree",
  "workspace.search",
  "file.preview",
  "notifier.get",
  "push.info",
  "git.diff",
  "transcript.sync",
  "transcript.media",
  "transcript.details",
  "transcript.content"
]);

export function recoveryPolicy(method: string): RpcRecoveryPolicy {
  return RETRYABLE_READS.has(method) ? "retry-read" : "manual-confirm";
}

export function isNonRetryableError(err: unknown): boolean {
  if (!err) return false;
  const name =
    typeof err === "object" && "name" in err
      ? String((err as { name?: unknown }).name ?? "")
      : "";
  if (name === "DeviceRevokedError" || name === "AbortError") return true;
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "";
  return /revoked|unpair|unauthorized|forbidden|取消.*配对|未配对|拒绝访问|已取消/i.test(
    message
  );
}
