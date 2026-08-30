export type InboundControlAction = "opt_out" | "resume" | "human";

export interface InboundControl {
  action: InboundControlAction;
  acknowledgement: string;
}

function normalized(text: string): string {
  return text
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase()
    .replace(/[.!！?？,，。;；:："“”'‘’()[\]{}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Deterministic channel controls run before the Agent. These commands change
 * delivery authorization, so probabilistic model classification is not an
 * appropriate enforcement boundary.
 */
export function classifyInboundControl(text: string): InboundControl | undefined {
  const value = normalized(text);
  if (!value) return undefined;

  if (
    /^(stop|unsubscribe|opt out|cancel subscription)$/u.test(value)
    || /^(退订|取消订阅|停止联系|停止发送|别联系我|别再发了|不要联系我|不要再联系我|不要再发消息)$/u.test(value)
    || /^(parar|cancelar inscrição|não me contacte|não envie mais)$/u.test(value)
    || /^(detener|cancelar suscripción|no me contacten|no envíen más)$/u.test(value)
    || /^(arrêter|se désabonner|ne me contactez plus)$/u.test(value)
  ) {
    const acknowledgement = /[\p{Script=Han}]/u.test(value)
      ? "好的，已停止自动消息。需要恢复时请发送“START”。"
      : /\b(parar|não|inscrição)\b/u.test(value)
        ? "Certo. As mensagens automáticas foram interrompidas. Envie START para retomar."
        : /\b(detener|suscripción|contacten|envíen)\b/u.test(value)
          ? "De acuerdo. Los mensajes automáticos se han detenido. Envía START para reanudarlos."
          : /\b(arrêter|désabonner|contactez)\b/u.test(value)
            ? "D’accord. Les messages automatiques sont arrêtés. Envoyez START pour les réactiver."
            : "Understood. Automated messages have been stopped. Send START to resume.";
    return { action: "opt_out", acknowledgement };
  }

  if (
    /^(start|resume|resubscribe)$/u.test(value)
    || /^(恢复联系|恢复消息|继续联系|可以继续联系|重新订阅)$/u.test(value)
    || /^(reanudar|retomar|réactiver)$/u.test(value)
  ) {
    const acknowledgement = /[\p{Script=Han}]/u.test(value)
      ? "已恢复自动客服。请告诉我您想了解的产品、规格或价格。"
      : "Automated customer service is active again. Tell me which product, specification, or price you need.";
    return { action: "resume", acknowledgement };
  }

  if (
    /(人工客服|真人客服|转人工|找人工|找真人|人工服务|销售人员|找销售)/u.test(value)
    || /\b(human agent|real person|live agent|customer representative|speak to (?:a )?human|talk to (?:a )?human)\b/u.test(value)
    || /\b(agente humano|persona real|asesor humano|representante humano)\b/u.test(value)
    || /\b(atendente humano|pessoa real|falar com (?:um )?humano)\b/u.test(value)
    || /\b(conseiller humain|personne réelle|agent humain)\b/u.test(value)
  ) {
    const acknowledgement = /[\p{Script=Han}]/u.test(value)
      ? "好的，已转入人工处理，工作人员会继续跟进。"
      : /\b(agente humano|persona real|asesor humano|representante humano)\b/u.test(value)
        ? "De acuerdo. La conversación se ha enviado al equipo humano para continuar el seguimiento."
        : /\b(atendente humano|pessoa real|falar com)\b/u.test(value)
          ? "Certo. A conversa foi encaminhada para a equipe humana continuar o atendimento."
          : /\b(conseiller humain|personne réelle|agent humain)\b/u.test(value)
            ? "D’accord. La conversation a été transmise à l’équipe humaine pour le suivi."
            : "Understood. This conversation has been handed to the human team for follow-up.";
    return { action: "human", acknowledgement };
  }

  return undefined;
}

