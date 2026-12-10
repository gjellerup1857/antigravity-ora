/**
 * Ora Secret Redaction Engine (zero external dependencies, strict O(n) ReDoS-safe)
 *
 * Exports:
 *  - REDACT_MARKERS
 *  - redactSecrets(text)
 *  - redactObject(value, options?)
 *  - createStreamRedactor(options?)
 *
 * Guarantees:
 *  - Linear-time scanning (no nested quantifiers or catastrophic backtracking).
 *  - Idempotent: redactSecrets(redactSecrets(s)) === redactSecrets(s).
 *  - Preserves debugging semantics via typed markers ([REDACTED:BEARER], [REDACTED:DB_CRED], etc.).
 *  - Low false-positive rate on normal code, TypeScript types, file paths, git SHAs, and safe counters.
 */

export const REDACT_MARKERS = Object.freeze({
  PRIVATE_KEY: "[REDACTED:PRIVATE_KEY]",
  DB_CRED: "[REDACTED:DB_CRED]",
  BEARER: "[REDACTED:BEARER]",
  BASIC_AUTH: "[REDACTED:BASIC_AUTH]",
  COOKIE: "[REDACTED:COOKIE]",
  API_KEY: "[REDACTED:API_KEY]",
  JWT: "[REDACTED:JWT]",
  OPENAI_KEY: "[REDACTED:OPENAI_KEY]",
  ANTHROPIC_KEY: "[REDACTED:ANTHROPIC_KEY]",
  GOOGLE_KEY: "[REDACTED:GOOGLE_KEY]",
  AWS_KEY: "[REDACTED:AWS_KEY]",
  GITHUB_TOKEN: "[REDACTED:GITHUB_TOKEN]",
  GITLAB_TOKEN: "[REDACTED:GITLAB_TOKEN]",
  SLACK_TOKEN: "[REDACTED:SLACK_TOKEN]",
  STRIPE_KEY: "[REDACTED:STRIPE_KEY]",
  URL_SECRET: "[REDACTED:URL_SECRET]",
  CLI_SECRET: "[REDACTED:CLI_SECRET]",
  ENV_SECRET: "[REDACTED:ENV_SECRET]",
  SENSITIVE_FIELD: "[REDACTED:SENSITIVE_FIELD]",
});

const ALREADY_REDACTED_RE = /^\[REDACTED(?::[A-Z0-9_]+)?\]$/;
const MAX_PEM_LINES = 256;

const PEM_BEGIN_LINE_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END_LINE_RE = /-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/;
const PEM_BEGIN_TO_EOL_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----[^\r\n]*/;
const PEM_BODY_OR_HEADER_RE =
  /^(?:[A-Za-z0-9+/=_-]{1,128}|(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset)\s*:[^\r\n]{0,128})$/i;

// Single-line escaped PEM (e.g. JSON-stringified "-----BEGIN RSA PRIVATE KEY-----\\nMIIE...\\n-----END RSA PRIVATE KEY-----")
const PEM_INLINE_ESCAPED_RE =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----(?:\\r?\\n|[A-Za-z0-9+/=_ -]){1,8192}-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/g;

// Database & cache connection URIs (matched as single non-whitespace URI token, split by lastIndexOf('@') in authority)
const DB_URI_TOKEN_RE =
  /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|clickhouse):\/\/)([^\s"'`<>()[\]{}]+)/gi;

// HTTP Auth headers & cookies
const HTTP_BEARER_HEADER_RE =
  /(^|[\r\n,;{\s"'`])((?:proxy-)?authorization\s*[:=]\s*["']?)(bearer\s+)([A-Za-z0-9._~+/=-]{8,}|\[REDACTED(?::[A-Z0-9_]+)?\])/gi;
const HTTP_BASIC_HEADER_RE =
  /(^|[\r\n,;{\s"'`])((?:proxy-)?authorization\s*[:=]\s*["']?)(basic\s+)([A-Za-z0-9+/=]{8,}|\[REDACTED(?::[A-Z0-9_]+)?\])/gi;
const HTTP_API_KEY_HEADER_RE =
  /(^|[\r\n,;{\s"'`])((?:x-api-key|x-auth-token|x-access-token)\s*[:=]\s*["']?)([^\s"'`,;}\]]{8,})/gi;
const HTTP_COOKIE_HEADER_LINE_RE =
  /(^|[\r\n])((?:set-)?cookie\s*:\s*)([^\r\n]+)/gi;
const JSON_COOKIE_FIELD_RE =
  /(["'](?:set-)?cookie["']\s*:\s*)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})')/gi;

// JWT (header and payload both begin with base64url '{"' -> 'eyJ')
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

// Cloud & AI API key prefixes (strict precedence: more specific prefixes first)
const ANTHROPIC_KEY_RE = /\bsk-ant-(?:api\d{2}-|admin\d{2}-)?[A-Za-z0-9_-]{16,}\b/g;
const OPENAI_MODERN_KEY_RE = /\bsk-(?:proj|svcacct|admin|none)-[A-Za-z0-9_-]{16,}\b/g;
const OPENAI_LEGACY_KEY_RE = /\bsk-[A-Za-z0-9]{20,}\b/g;
const STRIPE_KEY_RE = /\b(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})\b/g;
const GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,64}\b/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g;
const GITHUB_TOKEN_RE = /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const GITLAB_TOKEN_RE = /\bglpat-[A-Za-z0-9_-]{20,}\b/g;
const SLACK_TOKEN_RE = /\b(?:xox[baprs]-[0-9A-Za-z-]{10,}|xapp-\d-[A-Za-z0-9-]{10,})\b/g;
const OTHER_VENDOR_KEY_RE =
  /\b(?:npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{30,}|hf_[A-Za-z0-9]{30,}|sbp_[a-f0-9]{40}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})\b/g;

// Standalone Bearer token
const STANDALONE_BEARER_RE = /\b(Bearer[ \t]+)([A-Za-z0-9._~+/=-]{8,}|\[REDACTED(?::[A-Z0-9_]+)?\])/gi;

// URL query parameters with sensitive keys
const URL_QUERY_SECRET_RE =
  /([?&](?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|client[_-]?secret|x-amz-signature|x-amz-security-token|sig)=)([^&\s"'`<>]+)/gi;

// CLI long flags (--token <val>, --api-key=<val>) — intentionally excludes single-dash flags like -p / -k
const CLI_FLAG_SECRET_RE =
  /(^|[\s"'`])(--(?:api[-_]?key|token|access[-_]?token|auth[-_]?token|secret|client[-_]?secret|password|passwd|private[-_]?key|pat))([ \t]*=[ \t]*|[ \t]+)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"'`;&|<>()[\]{}]{4,}))/gi;

// .env / config / JSON key-value secret assignments (key length bounded to <= 64 chars)
const ENV_ASSIGN_RE =
  /(^|[\r\n\s,{;(])(["']?)([A-Za-z_][A-Za-z0-9_.-]{1,63})\2([ \t]*[:=][ \t]*)(?:"([^"\r\n]{1,1024})"|'([^'\r\n]{1,1024})'|([^\s"'`,;)}\]]{1,512}))/g;

// Anti-false-positive sets & patterns
const SAFE_PLACEHOLDERS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "none",
  "nil",
  "nan",
  "empty",
  "changeme",
  "change_me",
  "change-me",
  "placeholder",
  "example",
  "dummy",
  "mock",
  "redacted",
  "masked",
  "xxx",
  "xxxx",
  "xxxxx",
  "xxxxxx",
  "your_api_key",
  "your-api-key",
  "your_token",
  "your-token",
  "your_secret",
  "your-secret",
  "your_password",
  "your-password",
  "insert_here",
  "todo",
  "replace_me",
  "replace-me",
]);

const CODE_TYPE_KEYWORDS = new Set([
  "string",
  "number",
  "boolean",
  "any",
  "unknown",
  "never",
  "void",
  "object",
  "symbol",
  "bigint",
  "buffer",
  "promise",
  "record",
  "array",
  "optional",
  "readonly",
  "str",
  "int",
  "float",
  "bool",
  "bytes",
  "interface",
  "type",
]);

const CODE_EXPR_PREFIX_RE =
  /^(?:process\.env\.|import\.meta\.env\.|os\.environ|os\.Getenv|this\.|self\.|req\.|res\.|ctx\.|config\.|cfg\.|options\.|opts\.|args\.|payload\.|params\.|headers\.|env\.|secrets\.|vault\.)/i;

const TEMPLATE_REF_RE =
  /^(?:\$\{?[A-Za-z_][A-Za-z0-9_.-]*\}?|%[A-Za-z_][A-Za-z0-9_]*%|\{\{[^}]{1,80}\}\}|<[^>]{1,64}>)$/;

const SAFE_KEY_SUFFIX_RE =
  /(?:^|[_-])(?:path|file|filepath|dir|directory|url|uri|host|hostname|port|name|count|cnt|limit|max|min|ttl|expiry|expires|timeout|duration|interval|enabled|disabled|flag|header|headers|length|len|size|bytes|est|estimate|type|kind|mode|format|prefix|suffix|label|desc|description|status|code|error|err|field|fields|id|ids|index|idx|list|map|set|schema|version|ver|hash|algo|algorithm|alg|issuer|iss|audience|aud|subject|sub|scope|scopes|region|endpoint|provider|source|src|strategy|policy|rule|rules|matcher|pattern|regex|re|replaces|marker|markers)$/i;

const SAFE_CAMEL_SUFFIX_RE =
  /(?:Path|File|FilePath|Dir|Directory|Url|Uri|Host|Port|Name|Count|Limit|Max|Min|Ttl|Expiry|Expires|Timeout|Duration|Enabled|Disabled|Header|Headers|Length|Size|Bytes|Est|Type|Kind|Mode|Format|Prefix|Suffix|Label|Status|Code|Error|Field|Id|Ids|Index|Schema|Version|Hash|Algo|Algorithm|Issuer|Audience|Scope|Region|Endpoint|Provider|Source|Policy|Rule|Pattern|Regex|Marker)$/;

const SENSITIVE_KEY_CORE_RE =
  /(?:^|[_-])(?:api[_-]?key|apikey|secret|secret[_-]?key|token|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|private[_-]?key|client[_-]?secret|webhook[_-]?secret|signing[_-]?secret|encryption[_-]?key|master[_-]?key|password|passwd|pwd|credential|credentials|authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|x[_-]?api[_-]?key|aws[_-]?secret[_-]?access[_-]?key)$/i;

const SENSITIVE_CAMEL_KEY_RE =
  /^(?:[a-z][a-z0-9]*)?(?:ApiKey|Secret|SecretKey|Token|AccessToken|AuthToken|RefreshToken|IdToken|PrivateKey|ClientSecret|WebhookSecret|SigningSecret|Password|Passwd|Credential|Credentials)$/;

const FILE_EXT_PATH_RE =
  /^(?:\.\.?\/|\/|[A-Za-z]:\\).+|^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+$|^[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonl|md|go|py|rs|java|yml|yaml|toml|env|txt|log|pem|key|crt)$/i;

function isAlreadyRedacted(val) {
  return ALREADY_REDACTED_RE.test(val);
}

function isSensitiveKeyName(rawKey) {
  const key = String(rawKey || "").trim();
  if (!key || key.length > 64) return false;
  if (SAFE_KEY_SUFFIX_RE.test(key) || SAFE_CAMEL_SUFFIX_RE.test(key)) {
    return false;
  }
  const lower = key.toLowerCase();
  // Exclude common non-secret counters/settings like max_tokens, token_budget, saved_tokens
  if (
    lower.includes("tokens") ||
    lower.startsWith("max_") ||
    lower.startsWith("min_") ||
    lower.startsWith("has_") ||
    lower.startsWith("is_") ||
    lower.startsWith("num_") ||
    lower.startsWith("total_") ||
    lower.startsWith("saved_")
  ) {
    return false;
  }
  return SENSITIVE_KEY_CORE_RE.test(key) || SENSITIVE_CAMEL_KEY_RE.test(key);
}

function isPlaceholderOrCodeExpr(rawVal, isQuoted) {
  const val = String(rawVal ?? "").trim();
  if (!val) return true;
  if (isAlreadyRedacted(val)) return true;
  if (val.length < 4) return true;
  if (/^[*•xX._-]{4,}$/.test(val)) return true;

  const lower = val.toLowerCase();
  if (SAFE_PLACEHOLDERS.has(lower)) return true;
  if (TEMPLATE_REF_RE.test(val)) return true;

  if (!isQuoted) {
    // Strip trailing type punctuation (e.g. "string;", "string|", "boolean?")
    const bare = lower.replace(/[;|?,]+$/, "");
    if (CODE_TYPE_KEYWORDS.has(bare)) return true;
    if (CODE_EXPR_PREFIX_RE.test(val)) return true;
    if (val.includes("(") || val.includes(")") || val.startsWith("{") || val.startsWith("[")) {
      return true;
    }
    // Pure numeric literals (e.g. token = 800) or relative/source file paths
    if (/^-?\d+(?:\.\d+)?$/.test(val)) return true;
    if (FILE_EXT_PATH_RE.test(val)) return true;
  }

  return false;
}

/**
 * Linear-time PEM private key redactor (handles complete blocks, truncated blocks, and escaped inline PEM).
 */
function redactPemBlocks(text) {
  if (!text.includes("-----BEGIN ")) return text;

  let out = text.replace(PEM_INLINE_ESCAPED_RE, REDACT_MARKERS.PRIVATE_KEY);
  if (!out.includes("-----BEGIN ")) return out;

  const lines = out.split(/\r?\n/);
  const result = [];
  let inPem = false;
  let pemLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (inPem) {
      if (PEM_END_LINE_RE.test(line)) {
        inPem = false;
        pemLines = 0;
        continue;
      }
      const trimmed = line.trim();
      if (pemLines < MAX_PEM_LINES && (trimmed === "" || PEM_BODY_OR_HEADER_RE.test(trimmed))) {
        pemLines++;
        continue;
      }
      // Truncated PEM ended before an explicit END marker; stop consuming and process current line normally
      inPem = false;
      pemLines = 0;
    }

    if (PEM_BEGIN_LINE_RE.test(line)) {
      if (PEM_END_LINE_RE.test(line)) {
        // Single-line literal BEGIN ... END
        const startIdx = line.search(PEM_BEGIN_LINE_RE);
        const endMatch = PEM_END_LINE_RE.exec(line);
        if (startIdx >= 0 && endMatch && endMatch.index >= startIdx) {
          const endPos = endMatch.index + endMatch[0].length;
          result.push(line.slice(0, startIdx) + REDACT_MARKERS.PRIVATE_KEY + line.slice(endPos));
          continue;
        }
      }
      inPem = true;
      pemLines = 0;
      result.push(line.replace(PEM_BEGIN_TO_EOL_RE, REDACT_MARKERS.PRIVATE_KEY));
      continue;
    }

    result.push(line);
  }

  return result.join("\n");
}

/**
 * Redact credentials inside database/cache connection URIs while keeping scheme, host, port, and path.
 * Uses lastIndexOf('@') inside the authority segment so unescaped '@' in passwords is handled in O(n).
 */
function redactDbUris(text) {
  if (!text.includes("://")) return text;

  return text.replace(DB_URI_TOKEN_RE, (full, scheme, rest) => {
    let authEnd = rest.length;
    for (let i = 0; i < rest.length; i++) {
      const ch = rest[i];
      if (ch === "/" || ch === "?" || ch === "#") {
        authEnd = i;
        break;
      }
    }
    const authority = rest.slice(0, authEnd);
    const atIdx = authority.lastIndexOf("@");
    if (atIdx <= 0) return full;

    const userInfo = authority.slice(0, atIdx);
    if (userInfo === REDACT_MARKERS.DB_CRED) return full;
    if (!userInfo.includes(":")) return full;

    const afterAt = rest.slice(atIdx); // starts with '@'
    return `${scheme}${REDACT_MARKERS.DB_CRED}${afterAt}`;
  });
}

/**
 * Redact secrets from arbitrary text in strict linear time (idempotent).
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  if (text === null || text === undefined) return "";
  let s = typeof text === "string" ? text : String(text);
  if (!s) return "";

  // 1. PEM private key blocks (multiline & truncated)
  s = redactPemBlocks(s);

  // 2. Database & cache connection URIs (postgres, mysql, mongodb, redis, amqp, etc.)
  s = redactDbUris(s);

  // 3. HTTP Authorization / x-api-key / Cookie headers
  s = s.replace(HTTP_BEARER_HEADER_RE, (m, lead, hdr, scheme, tok) =>
    isAlreadyRedacted(tok) || isPlaceholderOrCodeExpr(tok, false)
      ? m
      : `${lead}${hdr}${scheme}${REDACT_MARKERS.BEARER}`
  );
  s = s.replace(HTTP_BASIC_HEADER_RE, (m, lead, hdr, scheme, tok) =>
    isAlreadyRedacted(tok) || isPlaceholderOrCodeExpr(tok, false)
      ? m
      : `${lead}${hdr}${scheme}${REDACT_MARKERS.BASIC_AUTH}`
  );
  s = s.replace(HTTP_API_KEY_HEADER_RE, (m, lead, hdr, val) =>
    isAlreadyRedacted(val) || isPlaceholderOrCodeExpr(val, false)
      ? m
      : `${lead}${hdr}${REDACT_MARKERS.API_KEY}`
  );
  s = s.replace(HTTP_COOKIE_HEADER_LINE_RE, (m, lead, hdr, val) => {
    const trimmed = val.trim();
    if (!trimmed || isAlreadyRedacted(trimmed)) return m;
    return `${lead}${hdr}${REDACT_MARKERS.COOKIE}`;
  });
  s = s.replace(JSON_COOKIE_FIELD_RE, (m, prefix, dq, sq) => {
    const raw = dq ?? sq ?? "";
    const quote = dq !== undefined ? '"' : "'";
    if (isAlreadyRedacted(raw.trim())) return m;
    return `${prefix}${quote}${REDACT_MARKERS.COOKIE}${quote}`;
  });

  // 4. JWT tokens (three Base64URL segments with eyJ header & payload)
  if (s.includes("eyJ")) {
    s = s.replace(JWT_RE, REDACT_MARKERS.JWT);
  }

  // 5. High-precision cloud & AI API keys
  s = s.replace(ANTHROPIC_KEY_RE, REDACT_MARKERS.ANTHROPIC_KEY);
  s = s.replace(OPENAI_MODERN_KEY_RE, REDACT_MARKERS.OPENAI_KEY);
  s = s.replace(OPENAI_LEGACY_KEY_RE, (m) =>
    /[0-9]/.test(m) && /[A-Za-z]/.test(m) ? REDACT_MARKERS.OPENAI_KEY : m
  );
  s = s.replace(STRIPE_KEY_RE, REDACT_MARKERS.STRIPE_KEY);
  s = s.replace(GOOGLE_KEY_RE, REDACT_MARKERS.GOOGLE_KEY);
  s = s.replace(AWS_KEY_RE, REDACT_MARKERS.AWS_KEY);
  s = s.replace(GITHUB_TOKEN_RE, REDACT_MARKERS.GITHUB_TOKEN);
  s = s.replace(GITLAB_TOKEN_RE, REDACT_MARKERS.GITLAB_TOKEN);
  s = s.replace(SLACK_TOKEN_RE, REDACT_MARKERS.SLACK_TOKEN);
  s = s.replace(OTHER_VENDOR_KEY_RE, REDACT_MARKERS.API_KEY);

  // 6. Standalone Bearer tokens outside Authorization header
  s = s.replace(STANDALONE_BEARER_RE, (m, prefix, tok) =>
    isAlreadyRedacted(tok) || isPlaceholderOrCodeExpr(tok, false)
      ? m
      : `${prefix}${REDACT_MARKERS.BEARER}`
  );

  // 7. URL query parameters carrying secrets
  if (s.includes("?") || s.includes("&")) {
    s = s.replace(URL_QUERY_SECRET_RE, (m, prefix, val) =>
      isAlreadyRedacted(val) || isPlaceholderOrCodeExpr(val, false)
        ? m
        : `${prefix}${REDACT_MARKERS.URL_SECRET}`
    );
  }

  // 8. CLI flag style secrets (--token <val>, --api-key=<val>)
  if (s.includes("--")) {
    s = s.replace(CLI_FLAG_SECRET_RE, (m, lead, flag, sep, dq, sq, bare) => {
      if (dq !== undefined) {
        if (isPlaceholderOrCodeExpr(dq, true)) return m;
        return `${lead}${flag}${sep}"${REDACT_MARKERS.CLI_SECRET}"`;
      }
      if (sq !== undefined) {
        if (isPlaceholderOrCodeExpr(sq, true)) return m;
        return `${lead}${flag}${sep}'${REDACT_MARKERS.CLI_SECRET}'`;
      }
      if (bare !== undefined) {
        // Never mask another CLI flag (e.g. `--token --help`)
        if (bare.startsWith("-") || isPlaceholderOrCodeExpr(bare, false)) return m;
        return `${lead}${flag}${sep}${REDACT_MARKERS.CLI_SECRET}`;
      }
      return m;
    });
  }

  // 9. .env / config / JSON key-value secret assignments
  s = s.replace(ENV_ASSIGN_RE, (m, lead, keyQuote, key, sep, dq, sq, bare) => {
    if (!isSensitiveKeyName(key)) return m;
    if (dq !== undefined) {
      if (isPlaceholderOrCodeExpr(dq, true)) return m;
      if (/^(?:bearer|basic)\s+\[REDACTED(?::[A-Z0-9_]+)?\]$/i.test(dq.trim())) return m;
      return `${lead}${keyQuote}${key}${keyQuote}${sep}"${REDACT_MARKERS.ENV_SECRET}"`;
    }
    if (sq !== undefined) {
      if (isPlaceholderOrCodeExpr(sq, true)) return m;
      if (/^(?:bearer|basic)\s+\[REDACTED(?::[A-Z0-9_]+)?\]$/i.test(sq.trim())) return m;
      return `${lead}${keyQuote}${key}${keyQuote}${sep}'${REDACT_MARKERS.ENV_SECRET}'`;
    }
    if (bare !== undefined) {
      // Preserve HTTP auth scheme keywords (already redacted by rules 3 & 6)
      if (/^(?:bearer|basic|digest)$/i.test(bare)) return m;
      if (isPlaceholderOrCodeExpr(bare, false)) return m;
      return `${lead}${keyQuote}${key}${keyQuote}${sep}${REDACT_MARKERS.ENV_SECRET}`;
    }
    return m;
  });

  return s;
}

const DEFAULT_OBJECT_OPTS = Object.freeze({
  maxDepth: 32,
  maxNodes: 10_000,
  redactSensitiveKeys: true,
});

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Deeply redact secrets across arbitrary JS values without mutating inputs.
 * Protects against circular references, extreme nesting depth, and node-count bombs.
 * @param {unknown} value
 * @param {{ maxDepth?: number, maxNodes?: number, redactSensitiveKeys?: boolean }} [options]
 * @returns {unknown}
 */
export function redactObject(value, options = {}) {
  const maxDepth =
    typeof options.maxDepth === "number" && options.maxDepth > 0
      ? options.maxDepth
      : DEFAULT_OBJECT_OPTS.maxDepth;
  const maxNodes =
    typeof options.maxNodes === "number" && options.maxNodes > 0
      ? options.maxNodes
      : DEFAULT_OBJECT_OPTS.maxNodes;
  const redactSensitiveKeys =
    options.redactSensitiveKeys !== undefined
      ? Boolean(options.redactSensitiveKeys)
      : DEFAULT_OBJECT_OPTS.redactSensitiveKeys;

  const ancestors = new Set();
  const state = { nodes: 0 };

  function redactStringForKey(key, rawStr) {
    const masked = redactSecrets(rawStr);
    if (!redactSensitiveKeys || !key || !isSensitiveKeyName(key)) {
      return masked;
    }
    // If redactSecrets already produced a specific marker (e.g. Bearer/OpenAI/JWT), keep it
    if (masked !== rawStr || isAlreadyRedacted(masked.trim())) {
      return masked;
    }
    if (isPlaceholderOrCodeExpr(rawStr, true)) {
      return masked;
    }
    return REDACT_MARKERS.SENSITIVE_FIELD;
  }

  function walk(node, depth, parentKey) {
    if (node === null || node === undefined) return node;

    const t = typeof node;
    if (t === "string") return redactStringForKey(parentKey, node);
    if (t === "number" || t === "boolean") return node;
    if (t === "bigint") return String(node);
    if (t === "function" || t === "symbol") return undefined;

    if (state.nodes >= maxNodes) return "[Truncated]";
    if (depth >= maxDepth) return "[MaxDepth]";
    state.nodes++;

    if (node instanceof Date) {
      return Number.isNaN(node.getTime()) ? null : node.toISOString();
    }
    if (node instanceof RegExp) {
      return redactSecrets(node.toString());
    }
    if (Buffer.isBuffer(node) || ArrayBuffer.isView(node)) {
      return `[Binary:${node.byteLength}B]`;
    }
    if (node instanceof Error) {
      const errOut = {
        name: String(node.name || "Error"),
        message: redactSecrets(node.message || ""),
      };
      if (node.stack) errOut.stack = redactSecrets(node.stack);
      if (node.code !== undefined) errOut.code = String(node.code);
      return errOut;
    }

    if (ancestors.has(node)) {
      return "[Circular]";
    }
    ancestors.add(node);

    try {
      if (Array.isArray(node)) {
        const arr = new Array(node.length);
        for (let i = 0; i < node.length; i++) {
          arr[i] = walk(node[i], depth + 1, "");
        }
        return arr;
      }

      if (node instanceof Set) {
        const arr = [];
        for (const item of node) {
          arr.push(walk(item, depth + 1, ""));
        }
        return arr;
      }

      if (node instanceof Map) {
        const obj = {};
        for (const [k, v] of node.entries()) {
          const sk = String(k);
          if (UNSAFE_OBJECT_KEYS.has(sk)) continue;
          obj[sk] = walk(v, depth + 1, sk);
        }
        return obj;
      }

      const out = {};
      for (const key of Object.keys(node)) {
        if (UNSAFE_OBJECT_KEYS.has(key)) continue;
        const val = walk(node[key], depth + 1, key);
        if (val !== undefined) {
          out[key] = val;
        }
      }
      return out;
    } finally {
      ancestors.delete(node);
    }
  }

  return walk(value, 0, "");
}

/**
 * Stateful line-buffered stream redactor for chunked stdout/stderr capture.
 * Prevents secret leaks split across chunk boundaries and suppresses multiline PEM private keys.
 * @param {{ maxLineBufferBytes?: number }} [options]
 * @returns {{ push(chunk: string | Buffer): string, flush(): string }}
 */
export function createStreamRedactor(options = {}) {
  const maxLineBufferBytes =
    typeof options.maxLineBufferBytes === "number" && options.maxLineBufferBytes >= 1024
      ? options.maxLineBufferBytes
      : 256 * 1024;

  let buffer = "";
  let inPemBlock = false;
  let pemLinesSkipped = 0;

  function processSingleLine(line) {
    if (inPemBlock) {
      if (PEM_END_LINE_RE.test(line)) {
        inPemBlock = false;
        pemLinesSkipped = 0;
        return null;
      }
      const trimmed = line.trim();
      if (
        pemLinesSkipped < MAX_PEM_LINES &&
        (trimmed === "" || PEM_BODY_OR_HEADER_RE.test(trimmed))
      ) {
        pemLinesSkipped++;
        return null;
      }
      // Truncated PEM: exit suppression mode and process current non-PEM line normally
      inPemBlock = false;
      pemLinesSkipped = 0;
    }

    if (PEM_BEGIN_LINE_RE.test(line)) {
      if (PEM_END_LINE_RE.test(line)) {
        return redactSecrets(line);
      }
      inPemBlock = true;
      pemLinesSkipped = 0;
      const replaced = line.replace(PEM_BEGIN_TO_EOL_RE, REDACT_MARKERS.PRIVATE_KEY);
      return redactSecrets(replaced);
    }

    return redactSecrets(line);
  }

  return {
    push(chunk) {
      if (chunk === null || chunk === undefined) return "";
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (!text) return "";

      buffer += text;
      const outParts = [];

      let nlIdx = buffer.indexOf("\n");
      while (nlIdx !== -1) {
        let line = buffer.slice(0, nlIdx);
        const hasCr = line.endsWith("\r");
        if (hasCr) line = line.slice(0, -1);
        buffer = buffer.slice(nlIdx + 1);

        const processed = processSingleLine(line);
        if (processed !== null) {
          outParts.push(processed + (hasCr ? "\r\n" : "\n"));
        }
        nlIdx = buffer.indexOf("\n");
      }

      // Guard against pathological multi-megabyte single line without '\n'
      if (Buffer.byteLength(buffer, "utf8") > maxLineBufferBytes) {
        // Keep last 512 chars buffered so a secret at the forced split boundary stays intact
        const keepTail = 512;
        if (buffer.length > keepTail) {
          const head = buffer.slice(0, buffer.length - keepTail);
          buffer = buffer.slice(buffer.length - keepTail);
          const processed = processSingleLine(head);
          if (processed !== null) outParts.push(processed);
        }
      }

      return outParts.join("");
    },

    flush() {
      if (!buffer) {
        inPemBlock = false;
        pemLinesSkipped = 0;
        return "";
      }
      const tail = buffer;
      buffer = "";
      const processed = processSingleLine(tail);
      inPemBlock = false;
      pemLinesSkipped = 0;
      return processed === null ? "" : processed;
    },
  };
}
