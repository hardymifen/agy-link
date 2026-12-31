import { useSyncExternalStore } from "react";
import type { AgyLinkClient } from "../store/link-client";

export function LinkRoute({ client, detail = false }: { client: AgyLinkClient; detail?: boolean }) {
  const sample = useSyncExternalStore(client.routeMeter.subscribe, client.routeMeter.read);
  const route = sample?.route;
  const label = route === "lan" ? "局域网直连" : route === "public" ? "公网中转" : "线路待确认";
  const color = route === "lan" ? "text-[var(--ios-green)]" : route === "public" ? "text-[var(--ios-blue)]" : "text-[var(--label-2)]";
  const dot = route === "lan" ? "bg-[var(--ios-green)]" : route === "public" ? "bg-[var(--ios-blue)]" : "bg-[var(--ios-orange)]";
  const latency = sample?.ms == null ? "测速中" : `${sample.ms} ms`;
  return (
    <span
      className="inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap tabular-nums"
      title={sample ? "当前 WebSocket 到中继的往返用时" : "正在重新建立安全连接"}
      aria-label={`${label} · ${latency}`}
      data-testid="link-route"
    >
      <span className={`w-1.5 h-1.5 rounded-full ${dot} ${!sample ? "animate-pulse" : ""}`} aria-hidden />
      <span className={color}>{label}</span>
      <span className="text-[var(--label-2)]">· {latency}</span>
      {detail && <span className="text-[var(--label-2)]">（中继往返）</span>}
    </span>
  );
}
