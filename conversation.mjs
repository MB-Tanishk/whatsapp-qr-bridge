// Capture only new, readable content. Media placeholders are not customer intent.
export function conversationText(content) {
  return (content?.conversation || content?.extendedTextMessage?.text ||
    content?.imageMessage?.caption || content?.videoMessage?.caption ||
    content?.documentMessage?.caption || "").trim().slice(0, 4000);
}

export function conversationMessage(msg, content, startedAt) {
  const seconds = Number(msg?.messageTimestamp);
  const cutoff = Date.parse(startedAt);
  const text = conversationText(content);
  if (!msg?.key?.id || !text || !Number.isFinite(cutoff) || !Number.isSafeInteger(seconds) ||
      seconds * 1000 < cutoff || seconds * 1000 > Date.now() + 60000) return null;
  return {
    message_id: msg.key.id,
    direction: msg.key.fromMe ? "outbound" : "inbound",
    text,
    sent_at: new Date(seconds * 1000).toISOString(),
  };
}
