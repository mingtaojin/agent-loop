/**
 * Credential isolation, secret redaction, and silent provider quota-error detection.
 *
 * Keeps remote write tokens and collaboration secrets scoped strictly to the
 * control-plane host process while preventing agent subprocesses or persisted
 * diagnostics from leaking credentials.
 */

const HARD_STRIPPED_EXACT_KEYS = new Set<string>([
  'AGENTLOOP_AUTHKEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'CARGO_REGISTRY_TOKEN',
  'DATABASE_URL',
  'DOCKER_AUTH_CONFIG',
  'FEISHU_APP_ID',
  'FEISHU_APP_SECRET',
  'GH_ENTERPRISE_TOKEN',
  'GH_TOKEN',
  'GIT_ASKPASS',
  'GITHUB_API_TOKEN',
  'GITHUB_PAT',
  'GITHUB_TOKEN',
  'GITLAB_PRIVATE_TOKEN',
  'GITLAB_TOKEN',
  'GL_TOKEN',
  'JIRA_API_TOKEN',
  'LARK_APP_ID',
  'LARK_APP_SECRET',
  'MAGPIE_API_KEY',
  'NETRC',
  'NODE_AUTH_TOKEN',
  'NPM_TOKEN',
  'PYPI_TOKEN',
  'SSH_AGENT_PID',
  'SSH_ASKPASS',
  'SSH_AUTH_SOCK',
  'TWINE_PASSWORD',
]);

const PROXY_ENV_KEYS = new Set<string>([
  'ALL_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
]);

const HARD_STRIPPED_PREFIXES: readonly string[] = [
  'AGENTLOOP_REMOTE_',
  'AGENTLOOP_SECRET_',
  'FEISHU_',
  'GH_',
  'GITHUB_',
  'GITLAB_',
  'LARK_',
];

const HARD_STRIPPED_SUFFIXES: readonly string[] = [
  '_ACCESS_KEY',
  '_API_KEY',
  '_AUTH_TOKEN',
  '_CREDENTIAL',
  '_CREDENTIALS',
  '_PASSWD',
  '_PASSWORD',
  '_PRIVATE_KEY',
  '_SECRET',
  '_SECRET_KEY',
  '_TOKEN',
];

export interface EnvIsolationOptions {
  /** Extra environment variable names (exact, case-insensitive) to strip. */
  extraSecretKeys?: readonly string[];
  /** Environment variable names explicitly allowed even if they match a generic rule. */
  preserveKeys?: readonly string[];
}

/**
 * Determine whether an environment variable carries a remote write credential or secret
 * that must not be inherited by agent subprocesses.
 */
export function isStrippedSecretEnvKey(
  key: string,
  value?: string,
  options: EnvIsolationOptions = {},
): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return true;

  if (options.preserveKeys?.some(item => item.trim().toUpperCase() === upper)) {
    return false;
  }
  if (options.extraSecretKeys?.some(item => item.trim().toUpperCase() === upper)) {
    return true;
  }
  if (HARD_STRIPPED_EXACT_KEYS.has(upper)) return true;
  if (PROXY_ENV_KEYS.has(upper) && typeof value === 'string' && value.includes('@')) {
    return true;
  }
  if (HARD_STRIPPED_PREFIXES.some(prefix => upper.startsWith(prefix))) return true;
  if (HARD_STRIPPED_SUFFIXES.some(suffix => upper.endsWith(suffix))) return true;
  return false;
}

/**
 * Build a credential-isolated environment for an underlying agent subprocess.
 * Strips remote write tokens, Feishu/GitHub credentials, and credential-bearing
 * proxy URLs while preserving standard OS, toolchain, and runtime variables.
 */
export function buildIsolatedAgentEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: EnvIsolationOptions = {},
): NodeJS.ProcessEnv {
  const isolated: NodeJS.ProcessEnv = {};
  for (const [key, rawValue] of Object.entries(baseEnv)) {
    if (rawValue === undefined) continue;
    if (isStrippedSecretEnvKey(key, rawValue, options)) continue;
    isolated[key] = rawValue;
  }
  // Prevent interactive Git credential prompts inside headless worker subprocesses.
  isolated.GIT_TERMINAL_PROMPT ??= '0';
  isolated.GCM_INTERACTIVE ??= 'never';
  return isolated;
}

const SECRET_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  // GitHub classic & fine-grained PATs
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GITHUB_TOKEN]'],
  // Feishu / Lark tenant & user access tokens
  [/\b(?:t|u)-[A-Za-z0-9._-]{24,}\b/g, '[REDACTED_FEISHU_TOKEN]'],
  // OpenAI / Anthropic / generic sk-* API keys
  [/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_API_KEY]'],
  // AWS access key IDs
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  // Bearer / Basic authorization headers
  [/(\bAuthorization\s*:\s*(?:Bearer|Basic)\s+)[^\s'",;]+/gi, '$1[REDACTED]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, '$1[REDACTED]'],
  // URL-embedded credentials: https://user:pass@host
  [/(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, '$1[REDACTED]$3'],
  // Key-value secret assignments in logs or JSON snippets
  [/((?:["']?(?:app_?secret|client_?secret|api_?key|access_?token|refresh_?token|github_?token|gh_?token|password|passwd|private_?key)["']?\s*[:=]\s*["']?))([^"'\s,;}\]]{6,})/gi, '$1[REDACTED]'],
];

/**
 * Redact well-known tokens, API keys, and embedded credentials from diagnostic text.
 */
export function sanitizeSecretText(text: string): string {
  let result = text;
  for (const [pattern, replacement] of SECRET_REPLACEMENTS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

const PROVIDER_QUOTA_PATTERNS: readonly RegExp[] = [
  /individual\s+quota\s+reached[^\r\n]*/i,
  /(?:quota\s+exceeded|resource_exhausted)[^\r\n]*/i,
  /rate\s+limit\s+exceeded[^\r\n]*/i,
  /please\s+upgrade\s+your\s+subscription[^\r\n]*/i,
];

export interface ProviderRuntimeError {
  readonly code: 'PROVIDER_QUOTA_EXHAUSTED';
  readonly message: string;
}

/**
 * Detect silent upstream provider quota/rate-limit warnings returned alongside a normal
 * `stopReason: "end_turn"` response.
 *
 * Avoids false positives on substantive assistant responses that merely discuss quota
 * handling in prose by checking only the tail of responses without tool activity or
 * short standalone warning messages.
 */
export function detectProviderRuntimeError(
  assistantText: string,
  options: { hadToolActivity?: boolean } = {},
): ProviderRuntimeError | null {
  const trimmed = assistantText.trim();
  if (!trimmed) return null;
  // Long substantive responses or turns with completed tool calls that merely mention
  // "quota exceeded" in prose should not be misclassified as a silent provider abort.
  if (options.hadToolActivity && trimmed.length > 400) return null;
  if (trimmed.length > 1_200) return null;

  const tail = trimmed.slice(-600);
  for (const pattern of PROVIDER_QUOTA_PATTERNS) {
    const match = pattern.exec(tail);
    if (!match) continue;
    const lineStart = tail.lastIndexOf('\n', match.index) + 1;
    const rawLineEnd = tail.indexOf('\n', match.index + match[0].length);
    const lineEnd = rawLineEnd === -1 ? tail.length : rawLineEnd;
    const snippet = tail
      .slice(lineStart, lineEnd)
      .trim()
      .replace(/^[⚠⚠️\s]+/u, '')
      .trim();
    return {
      code: 'PROVIDER_QUOTA_EXHAUSTED',
      message: (snippet || match[0].trim()).slice(0, 300),
    };
  }
  return null;
}
