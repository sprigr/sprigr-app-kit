/**
 * The words an agent reads when a caller is not connected, and the connect
 * tool's description.
 *
 * The connect tool's description must promise an authorize URL: the
 * platform finds an app's connect tool by its name (connect|oauth) and a
 * description matching /(authoriz\w*|consent)[\s_-]*(url|link)/i
 * (sprigr-team packages/shared/src/utils/app-connect-tool.ts).
 */

export interface HintNames {
  name: string;
  connectTool: string;
}

export function connectToolDescription(n: HintNames): string {
  return (
    `Connect the caller's own ${n.name} account. Returns an authorize URL (authorize_url) to send to the person; ` +
    `they approve at ${n.name} and land back connected. The link works once, connects only the person or agent it was ` +
    `made for, and replaces an existing connection of that caller. \`connects\` says whose account it binds: \`user\` ` +
    `(the calling person) or \`agent\` (a shared agent with no person of its own).`
  );
}

export function notConnectedHint(n: HintNames): string {
  return `No ${n.name} account is connected for this caller. Call ${n.connectTool} and send the user the authorize link it returns.`;
}

export function connectionLostHint(n: HintNames): string {
  return `This caller's ${n.name} authorization stopped working. Call ${n.connectTool} and send the user the new link to reconnect.`;
}

/** For an agent with no bound person, whose connect link binds an account to the AGENT. */
export function sharedAgentConnectHint(n: HintNames): string {
  return (
    `This is a shared agent with no ${n.name} account of its own. Do not tell the person their own ${n.name} is not ` +
    `connected: it may be fine, and to use it they should ask through their own AI (their personal agent). This link ` +
    `connects a ${n.name} account to THIS AGENT, for everyone who uses it, so send it only to someone setting up a ` +
    `shared or service account for the agent. A team member's own login is refused unless the platform allows it, ` +
    `and so is an account already connected here as someone's own.`
  );
}

export function reconnectRequiredMessage(n: HintNames, detail: string): string {
  return `This user's ${n.name} authorization is no longer valid (${detail}). Call ${n.connectTool} and send the user the new link.`;
}
