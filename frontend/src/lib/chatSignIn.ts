export const CHAT_SIGN_IN_PATH = '/login?from=chat'
export const CHAT_RETURN_HASH = '#ask-title'

const DRAFT_KEY = 'suburblens:chat-sign-in-draft'

export function saveChatDraft(draft: string) {
  try {
    sessionStorage.setItem(DRAFT_KEY, draft)
  } catch {
    // Signing in still works when the browser blocks storage.
  }
}

export function readChatDraft() {
  try {
    return sessionStorage.getItem(DRAFT_KEY) ?? ''
  } catch {
    return ''
  }
}

export function clearChatDraft() {
  try {
    sessionStorage.removeItem(DRAFT_KEY)
  } catch {
    // Ignore unavailable storage.
  }
}
