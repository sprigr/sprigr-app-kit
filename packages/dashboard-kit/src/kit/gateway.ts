/**
 * Browser client for an app dashboard calling its own install's tools through
 * the Sprigr gateway. The dashboard opens with `#install_id=inst_...` in its
 * URL and the user's session cookie, so a call needs no key.
 */

const PROD_BASE = 'https://api.team.sprigr.com';
const STAGING_BASE = 'https://staging-api-team.sprigr.com';
const INSTALL_ID_RE = /^inst_[a-z0-9]{20}$/;
// The error text the app copies already show; kept so moving onto the kit changes no UI.
const ARROW = String.fromCharCode(0x2192);

/** The gateway for the page's host: staging on a staging host, else prod. */
export function gatewayBase(): string {
  return typeof window !== 'undefined' && window.location.hostname.includes('staging')
    ? STAGING_BASE
    : PROD_BASE;
}

/** The install id from the URL hash, or null when absent or malformed. */
export function readInstallIdFromHash(): string | null {
  if (typeof window === 'undefined') return null;
  const match = window.location.hash.match(/install_id=([^&]+)/);
  if (!match) return null;
  let id: string;
  try {
    id = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  return INSTALL_ID_RE.test(id) ? id : null;
}

export interface InvokeToolOptions {
  /** Gateway origin; defaults to gatewayBase(). */
  base?: string;
}

/** Calls a tool on this install. Returns the reply's `result`, or the whole reply when it has none. */
export async function invokeTool<T = unknown>(
  toolName: string,
  args: Record<string, unknown> = {},
  opts: InvokeToolOptions = {},
): Promise<T> {
  const installId = readInstallIdFromHash();
  if (!installId) {
    throw new Error('no install_id in URL hash (open this dashboard from the Sprigr Apps page)');
  }
  const base = opts.base ?? gatewayBase();
  const res = await fetch(
    `${base}/api/v1/data/marketplace/installations/${encodeURIComponent(installId)}/tools/${encodeURIComponent(toolName)}`,
    {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args }),
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${toolName} ${ARROW} ${res.status}: ${body}`);
  }
  const json = (await res.json()) as Record<string, unknown>;
  return ('result' in json ? json.result : json) as T;
}
