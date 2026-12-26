import { useSyncExternalStore } from "react";
import type { AgyLinkClient } from "../store/link-client";

export function LinkRoute({ client, detail = false }: { client: AgyLinkClient; detail?: boolean }) {
  const sample = useSyncExternalStore(client.routeMeter.subscribe, client.routeMeter.read);
  if (!sample) return <span>重连中…</span>;
  const label = sample.route === "lan" ? "局域网直连" : sample.route === "public" ? "公网中转" : "线路待确认";
  const color = sample.route === "lan" ? "text-[var(--ios-green)]" : sample.route === "public" ? "text-[var(--ios-blue)]" : "text-[var(--label-2)]";
  return (
    <span className="shrink-0 whitespace-nowrap tabular-nums" title="当前 WebSocket 到中继的往返用时">
      <span className={color}>{label}</span>
      {sample.ms == null ? " · 测速中" : ` · ${sample.ms} ms`}
      {detail && <span className="text-[var(--label-2)]">（中继往返）</span>}
    </span>
  );
}
