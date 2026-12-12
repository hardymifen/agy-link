import type { NotifierConfig } from "@agy-link/protocol";

export interface NotifyMessage {
  title: string;
  body: string;
  event: "done" | "error" | "permission" | "test";
  sessionId?: string;
  deviceId?: string;
  deepLinkUrl?: string;
}

async function postJson(url: string, body: unknown): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

export class NotifierService {
  constructor(private getConfig: () => NotifierConfig) {}

  async send(msg: NotifyMessage): Promise<{ sent: string[]; errors: string[] }> {
    const cfg = this.getConfig();
    if (msg.event !== "test") {
      if (!cfg.enabled) return { sent: [], errors: [] };
      if (msg.event === "done" && !cfg.notifyOnDone) return { sent: [], errors: [] };
      if (msg.event === "error" && !cfg.notifyOnError) return { sent: [], errors: [] };
      if (msg.event === "permission" && !cfg.notifyOnPermission) {
        return { sent: [], errors: [] };
      }
    }

    const safeDeepLink =
      msg.deepLinkUrl && /^https:\/\//i.test(msg.deepLinkUrl) ? msg.deepLinkUrl : undefined;
    const fullText = safeDeepLink
      ? `[AgyLink] ${msg.title}\n${msg.body}\n直达会话：${safeDeepLink}`
      : `[AgyLink] ${msg.title}\n${msg.body}`;
    const tasks: Array<Promise<{ channel: string; error?: string }>> = [];

    if (cfg.feishuWebhook.trim()) {
      tasks.push(
        postJson(cfg.feishuWebhook.trim(), {
          msg_type: "text",
          content: { text: fullText }
        })
          .then(() => ({ channel: "feishu" }))
          .catch((e: Error) => ({ channel: "feishu", error: e.message }))
      );
    }

    if (cfg.wecomWebhook.trim()) {
      tasks.push(
        postJson(cfg.wecomWebhook.trim(), {
          msgtype: "text",
          text: { content: fullText }
        })
          .then(() => ({ channel: "wecom" }))
          .catch((e: Error) => ({ channel: "wecom", error: e.message }))
      );
    }

    if (cfg.barkUrl.trim()) {
      const barkBase = cfg.barkUrl.trim().replace(/\/+$/, "");
      tasks.push(
        postJson(barkBase, {
          title: `AgyLink · ${msg.title}`,
          body: msg.body,
          group: "AgyLink",
          isArchive: "1",
          ...(safeDeepLink ? { url: safeDeepLink } : {})
        })
          .then(() => ({ channel: "bark" }))
          .catch((e: Error) => ({ channel: "bark", error: e.message }))
      );
    }

    if (cfg.customWebhook.trim()) {
      tasks.push(
        postJson(cfg.customWebhook.trim(), {
          source: "agy-link",
          event: msg.event,
          title: msg.title,
          body: msg.body,
          sessionId: msg.sessionId,
          deviceId: msg.deviceId,
          ...(safeDeepLink ? { url: safeDeepLink } : {}),
          ts: Date.now()
        })
          .then(() => ({ channel: "custom" }))
          .catch((e: Error) => ({ channel: "custom", error: e.message }))
      );
    }

    const results = await Promise.all(tasks);
    const sent = results.filter((r) => !r.error).map((r) => r.channel);
    const errors = results
      .filter((r) => r.error)
      .map((r) => `${r.channel}: ${r.error}`);
    return { sent, errors };
  }
}
