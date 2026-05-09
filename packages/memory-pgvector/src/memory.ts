interface MessageLike {
  role?: string
}

export interface SlidingWindowOptions {
  /** 保留的最近消息数量上限，默认 20 */
  maxMessages?: number
}

/**
 * 滑动窗口短期记忆
 *
 * 策略：始终保留 system 消息（第一条 role === 'system'），
 * 剩余消息只保留最近 N 条，防止上下文无限增长。
 *
 * 参考 AIwaifu（40行→保留最后6行）和 unsuperior-ai-waifu（环形缓冲区12条）的极简策略。
 */
export function applySlidingWindow<T extends MessageLike>(
  messages: T[],
  options: SlidingWindowOptions = {},
): T[] {
  const maxMessages = options.maxMessages ?? 20

  if (messages.length <= maxMessages + 1) {
    return messages
  }

  const systemMessage = messages[0]?.role === 'system' ? messages[0] : null
  const rest = systemMessage ? messages.slice(1) : messages

  const trimmed = rest.slice(-maxMessages)

  return systemMessage ? [systemMessage, ...trimmed] : trimmed
}
