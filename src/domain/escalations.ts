/**
 * 转人工工单(SPEC FR1.4 / FR3.2)。
 * wa_id 永远由服务端写入,不接受任何来自对话内容的身份。
 */

export interface Escalation {
  id: number;
  waId: string;
  reason: string;
  snapshot: string | null;
  status: "pending" | "handled";
  createdAt: number;
}

interface EscalationRow {
  id: number;
  wa_id: string;
  reason: string;
  snapshot: string | null;
  status: "pending" | "handled";
  created_at: number;
}
