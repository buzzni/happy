/**
 * Saycode specs/automation-result-channel-delivery R9 (plan D6) — a scheduled turn whose final answer the
 * app itself sends to the messenger target the user chose. Sent in front of that turn's input
 * (claudeRemote), never in the system prompt, so a provider kept for background work still gets it.
 * Claude only: the app sends a Claude conversation's answer alone. Without it the agent reads "post this to #channel" in the
 * schedule's prompt, calls a messenger send tool, and stops on an approval nobody is there to give.
 * It names no target: the agent has no need to know where the result goes.
 */
export const AUTOMATION_DELIVERY_PROMPT = [
  '<saycode-automation-delivery>',
  'This is a scheduled run. When it ends, Saycode itself sends your final answer to the messenger destination the user chose for this schedule. Do not send the result yourself with a Slack, Telegram or other messenger tool, even if the request asks you to post it somewhere: write the report as your final answer instead.',
  '</saycode-automation-delivery>',
].join('\n');
