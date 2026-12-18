/** Questions are pending until the next real user request resets the turn trace. */
export function hasPendingUserQuestion(toolTrace: readonly string[], response: string): boolean {
  if (toolTrace.some(entry => /^ask_user_question: succeeded(?:\s|$)/.test(entry))) return true;
  // Creator skills render question cards directly from their terminal YAML.
  return /```ya?ml\s*[\s\S]*?\bquestion:\s*\S[\s\S]*?\boptions:\s*[\s\S]*?-\s*label:\s*\S[\s\S]*?```/i.test(response);
}
