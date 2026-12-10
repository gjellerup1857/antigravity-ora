/**
 * Zero-dependency bilingual (Traditional/Simplified Chinese + English + code identifiers)
 * multi-field BM25F search engine for Ora Trace Bus.
 *
 * Design highlights:
 * - Linear-time tokenization (no nested quantifiers / zero ReDoS risk)
 * - Preserves full compound tokens (paths, filenames, error codes, snake/kebab/camelCase)
 *   AND splits camelCase, PascalCase, acronyms, alphanumeric boundaries, paths, and extensions
 * - CJK unigrams (0.5x for multi-char runs, 1.0x for single-char runs) + overlapping bigrams (1.0x)
 * - True BM25F per-field length normalization (using non-empty field average length)
 * - Two-pass inverted-index construction (`postings`) for <1-2ms warm search on 2,000+ traces
 * - Deterministic optional recency multiplier anchored to max index timestamp (not Date.now())
 */

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CHUNK_RE =
  /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|@?[A-Za-z0-9][A-Za-z0-9_./\\:@-]*[A-Za-z0-9]|[A-Za-z0-9]+/g;
const PURE_DIGITS_RE = /^\d+$/;

const DEFAULT_MAX_INPUT_CHARS = 16_384;
const DEFAULT_MAX_TOKENS = 2_048;

/**
 * Conservative debugging stopwords.
 * Deliberately preserves high-signal debugging words:
 * not, no, null, nan, err, ok, in, on, of, to, by, at, as, is, if, ts, js, go, py, db, ui, id, io.
 */
export const TRACE_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "into",
  "have",
  "has",
  "had",
  "was",
  "were",
  "been",
  "being",
  "are",
  "its",
  "our",
  "your",
  "their",
  "they",
  "them",
  "then",
  "than",
  "also",
  "just",
  "very",
  "some",
  "such",
  "的",
  "了",
  "在",
  "是",
  "與",
  "和",
  "及",
  "或",
  "之",
]);

function addMaxWeight(map, term, weight) {
  const prev = map.get(term);
  if (prev === undefined || weight > prev) {
    map.set(term, weight);
  }
}

/**
 * Split a single alphanumeric identifier on camelCase, PascalCase, acronym, and alpha-digit boundaries.
 * Executed BEFORE lowercasing so case boundaries are preserved.
 */
function splitCamelAndAlnum(ident) {
  const camelParts = ident
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(" ")
    .filter(Boolean);

  const out = [];
  for (const part of camelParts) {
    const lower = part.toLowerCase();
    if (lower.length >= 2 || PURE_DIGITS_RE.test(lower)) {
      out.push({ term: lower, weight: 0.8 });
    }
    const alnumParts = part
      .replace(/([A-Za-z])(\d)/g, "$1 $2")
      .replace(/(\d)([A-Za-z])/g, "$1 $2")
      .split(" ");
    if (alnumParts.length > 1) {
      for (const ap of alnumParts) {
        if (ap.length >= 2) {
          out.push({ term: ap.toLowerCase(), weight: 0.7 });
        }
      }
    }
  }
  return out;
}

function emitCjkChunk(chunk, out, stopwords, maxTokens) {
  const chars = Array.from(chunk);
  if (chars.length === 1) {
    const ch = chars[0];
    if ((!stopwords || !stopwords.has(ch)) && out.length < maxTokens) {
      out.push({ term: ch, weight: 1.0 });
    }
    return;
  }

  for (let i = 0; i < chars.length; i++) {
    if (out.length >= maxTokens) break;
    const ch = chars[i];
    if (!stopwords || !stopwords.has(ch)) {
      out.push({ term: ch, weight: 0.5 });
    }
    if (i + 1 < chars.length && out.length < maxTokens) {
      const bigram = ch + chars[i + 1];
      if (!stopwords || !stopwords.has(bigram)) {
        out.push({ term: bigram, weight: 1.0 });
      }
    }
  }
}

function emitCompoundChunk(rawChunk, out, stopwords, maxTokens) {
  const local = new Map();
  const normalized = rawChunk.replace(/\\/g, "/");
  const fullLower = normalized.toLowerCase();

  if (
    (fullLower.length >= 2 && fullLower.length <= 120) ||
    PURE_DIGITS_RE.test(fullLower)
  ) {
    addMaxWeight(local, fullLower, 1.0);
  }

  // Handle file:line:col or prefix:code segments (e.g. src/auth.ts:42:10)
  const colonParts = normalized.includes(":")
    ? normalized.split(":").filter(Boolean)
    : [normalized];

  if (colonParts.length > 1) {
    const first = colonParts[0].toLowerCase();
    if (first.length >= 2 && first.length <= 120) {
      addMaxWeight(local, first, 1.0);
    }
  }

  for (const cp of colonParts) {
    const pathParts = cp.includes("/") ? cp.split("/").filter(Boolean) : [cp];
    if (pathParts.length > 1) {
      const base = pathParts[pathParts.length - 1].toLowerCase();
      if (base.length >= 2 && base.length <= 120) {
        addMaxWeight(local, base, 1.0);
      }
    }

    for (const seg of pathParts) {
      const segLower = seg.toLowerCase();
      if (seg.includes(".") && segLower.length >= 2 && segLower.length <= 120) {
        addMaxWeight(local, segLower, 1.0);
      }

      const subParts = seg.split(/[_@.-]+/).filter(Boolean);
      for (const sp of subParts) {
        const spLower = sp.toLowerCase();
        if (spLower.length >= 2 || PURE_DIGITS_RE.test(spLower)) {
          addMaxWeight(local, spLower, 0.8);
        }
        for (const sub of splitCamelAndAlnum(sp)) {
          addMaxWeight(local, sub.term, sub.weight);
        }
      }
    }
  }

  for (const [term, weight] of local.entries()) {
    if (out.length >= maxTokens) break;
    if (stopwords && stopwords.has(term)) continue;
    out.push({ term, weight });
  }
}

/**
 * Bilingual + code-identifier tokenizer returning weighted terms.
 *
 * @param {string} text
 * @param {{
 *   stopwords?: Set<string> | null,
 *   maxInputChars?: number,
 *   maxTokens?: number
 * }} [opts]
 * @returns {Array<{ term: string, weight: number }>}
 */
export function tokenizeWeighted(text, opts = {}) {
  if (text === null || text === undefined) return [];
  const raw = String(text);
  if (!raw) return [];

  const stopwords =
    opts.stopwords === undefined ? TRACE_STOPWORDS : opts.stopwords;
  const maxInputChars =
    typeof opts.maxInputChars === "number" && opts.maxInputChars > 0
      ? opts.maxInputChars
      : DEFAULT_MAX_INPUT_CHARS;
  const maxTokens =
    typeof opts.maxTokens === "number" && opts.maxTokens > 0
      ? opts.maxTokens
      : DEFAULT_MAX_TOKENS;

  const bounded = raw.length > maxInputChars ? raw.slice(0, maxInputChars) : raw;
  const chunks = bounded.match(CHUNK_RE);
  if (!chunks) return [];

  const tokens = [];
  for (const chunk of chunks) {
    if (tokens.length >= maxTokens) break;
    if (CJK_CHAR_RE.test(chunk)) {
      emitCjkChunk(chunk, tokens, stopwords, maxTokens);
    } else {
      emitCompoundChunk(chunk, tokens, stopwords, maxTokens);
    }
  }
  return tokens;
}

/**
 * Flat bilingual + code-identifier tokenizer (compatible with skill-dock style callers).
 *
 * @param {string} text
 * @param {{
 *   stopwords?: Set<string> | null,
 *   maxInputChars?: number,
 *   maxTokens?: number
 * }} [opts]
 * @returns {string[]}
 */
export function tokenize(text, opts = {}) {
  return tokenizeWeighted(text, opts).map((t) => t.term);
}

function normalizeFieldStrings(val) {
  if (val === null || val === undefined) return [];
  if (Array.isArray(val)) {
    const out = [];
    for (const item of val) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed) out.push(trimmed);
      } else if (item !== null && item !== undefined) {
        const s = String(item).trim();
        if (s) out.push(s);
      }
    }
    return out;
  }
  const s = String(val).trim();
  return s ? [s] : [];
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/**
 * Generic multi-field BM25F search engine with precomputed inverted index (`postings`),
 * exact/substring boosts, pre-top-K filtering, and deterministic recency multiplier.
 */
export class BM25Index {
  /**
   * @param {Array<any>} docs
   * @param {{
   *   fields?: Array<{
   *     name: string,
   *     weight: number,
   *     b?: number,
   *     getValue: (doc: any) => string | string[]
   *   }>,
   *   k1?: number,
   *   stopwords?: Set<string> | null,
   *   getId?: (doc: any, idx: number) => string,
   *   getTimestampMs?: (doc: any) => number | null,
   *   boostFields?: Array<{
   *     getValue: (doc: any) => string | string[],
   *     exact?: number,
   *     basenameExact?: number,
   *     substring?: number,
   *     minQueryLen?: number
   *   }>
   * }} [config]
   */
  constructor(docs = [], config = {}) {
    const docList = Array.isArray(docs) ? docs : [];
    this.k1 = typeof config.k1 === "number" && config.k1 > 0 ? config.k1 : 1.5;
    this.stopwords =
      config.stopwords === undefined ? TRACE_STOPWORDS : config.stopwords;

    const fields =
      Array.isArray(config.fields) && config.fields.length > 0
        ? config.fields.map((f, idx) => ({
            name: f.name || `field_${idx}`,
            weight: typeof f.weight === "number" ? f.weight : 1.0,
            b: typeof f.b === "number" ? f.b : 0.75,
            getValue: typeof f.getValue === "function" ? f.getValue : () => "",
          }))
        : [
            {
              name: "text",
              weight: 1.0,
              b: 0.75,
              getValue: (d) => (typeof d === "string" ? d : JSON.stringify(d ?? "")),
            },
          ];

    const getId =
      typeof config.getId === "function"
        ? config.getId
        : (doc, idx) =>
            doc && typeof doc === "object" && typeof doc.trace_id === "string"
              ? doc.trace_id
              : String(idx);

    const getTimestampMs =
      typeof config.getTimestampMs === "function"
        ? config.getTimestampMs
        : null;

    this.boostRules = Array.isArray(config.boostFields)
      ? config.boostFields.map((bf) => ({
          exact: typeof bf.exact === "number" ? bf.exact : 0,
          basenameExact:
            typeof bf.basenameExact === "number" ? bf.basenameExact : 0,
          substring: typeof bf.substring === "number" ? bf.substring : 0,
          minQueryLen:
            typeof bf.minQueryLen === "number" && bf.minQueryLen >= 1
              ? bf.minQueryLen
              : 2,
          getValue: typeof bf.getValue === "function" ? bf.getValue : () => [],
        }))
      : [];

    this.docs = docList;
    this.N = docList.length;
    this.ids = new Array(this.N);
    this.timestamps = new Array(this.N);
    this.boostValues = new Array(this.N);
    this.postings = new Map();
    this.df = new Map();
    this.maxTimestampMs = null;

    if (this.N === 0) return;

    const fieldCount = fields.length;
    const totalFieldLen = new Float64Array(fieldCount);
    const nonEmptyFieldCount = new Uint32Array(fieldCount);

    // Pass 1: tokenize every field per doc, collect per-field lengths & boost texts
    const docFieldTfs = new Array(this.N);
    const docFieldLens = new Array(this.N);

    for (let i = 0; i < this.N; i++) {
      const doc = docList[i];
      this.ids[i] = String(getId(doc, i));

      let ts = null;
      if (getTimestampMs) {
        const rawTs = getTimestampMs(doc);
        if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
          ts = rawTs;
          if (this.maxTimestampMs === null || ts > this.maxTimestampMs) {
            this.maxTimestampMs = ts;
          }
        }
      }
      this.timestamps[i] = ts;

      if (this.boostRules.length > 0) {
        const bVals = new Array(this.boostRules.length);
        for (let r = 0; r < this.boostRules.length; r++) {
          const strs = normalizeFieldStrings(this.boostRules[r].getValue(doc));
          bVals[r] = strs.map((s) => s.replace(/\\/g, "/").toLowerCase());
        }
        this.boostValues[i] = bVals;
      }

      const fTfs = new Array(fieldCount);
      const fLens = new Float64Array(fieldCount);

      for (let f = 0; f < fieldCount; f++) {
        const strs = normalizeFieldStrings(fields[f].getValue(doc));
        if (strs.length === 0) {
          fTfs[f] = null;
          fLens[f] = 0;
          continue;
        }
        const joined = strs.length === 1 ? strs[0] : strs.join(" ");
        const toks = tokenizeWeighted(joined, { stopwords: this.stopwords });
        if (toks.length === 0) {
          fTfs[f] = null;
          fLens[f] = 0;
          continue;
        }
        const tfMap = new Map();
        let flen = 0;
        for (const tok of toks) {
          tfMap.set(tok.term, (tfMap.get(tok.term) || 0) + tok.weight);
          flen += tok.weight;
        }
        fTfs[f] = tfMap;
        fLens[f] = flen;
        totalFieldLen[f] += flen;
        nonEmptyFieldCount[f] += 1;
      }

      docFieldTfs[i] = fTfs;
      docFieldLens[i] = fLens;
    }

    // Compute per-field average length over non-empty documents (prevents sparse field distortion)
    const avgFieldLen = new Float64Array(fieldCount);
    for (let f = 0; f < fieldCount; f++) {
      avgFieldLen[f] =
        nonEmptyFieldCount[f] > 0
          ? Math.max(1.0, totalFieldLen[f] / nonEmptyFieldCount[f])
          : 1.0;
    }

    // Pass 2: fold normalized per-field TFs into BM25F virtual TF and populate postings
    for (let i = 0; i < this.N; i++) {
      const fTfs = docFieldTfs[i];
      const fLens = docFieldLens[i];
      const combinedTf = new Map();

      for (let f = 0; f < fieldCount; f++) {
        const tfMap = fTfs[f];
        if (!tfMap) continue;
        const { weight, b } = fields[f];
        if (weight <= 0) continue;
        const normDenom = 1 - b + b * (fLens[f] / avgFieldLen[f]);
        const scale = weight / (normDenom > 0 ? normDenom : 1);

        for (const [term, rawTf] of tfMap.entries()) {
          combinedTf.set(term, (combinedTf.get(term) || 0) + rawTf * scale);
        }
      }

      for (const [term, normTf] of combinedTf.entries()) {
        let list = this.postings.get(term);
        if (!list) {
          list = [];
          this.postings.set(term, list);
        }
        list.push({ docIdx: i, normTf });
        this.df.set(term, (this.df.get(term) || 0) + 1);
      }
    }
  }

  _computeBoost(docIdx, qLower) {
    if (this.boostRules.length === 0) return 0;
    const bVals = this.boostValues[docIdx];
    if (!bVals) return 0;

    let total = 0;
    for (let r = 0; r < this.boostRules.length; r++) {
      const rule = this.boostRules[r];
      if (qLower.length < rule.minQueryLen) continue;
      const vals = bVals[r];
      if (!vals || vals.length === 0) continue;

      let ruleBoost = 0;
      for (const v of vals) {
        if (rule.exact > 0 && v === qLower) {
          if (rule.exact > ruleBoost) ruleBoost = rule.exact;
          continue;
        }
        if (rule.basenameExact > 0) {
          const slashIdx = v.lastIndexOf("/");
          const base = slashIdx >= 0 ? v.slice(slashIdx + 1) : v;
          if (base === qLower && rule.basenameExact > ruleBoost) {
            ruleBoost = rule.basenameExact;
            continue;
          }
        }
        if (rule.substring > 0 && v.includes(qLower)) {
          if (rule.substring > ruleBoost) ruleBoost = rule.substring;
        }
      }
      total += ruleBoost;
    }
    return total;
  }

  _tokenizeQuery(q) {
    let toks = tokenizeWeighted(q, { stopwords: this.stopwords });
    // Zero-drop fallback: if all query terms were filtered as stopwords, retry without stopwords
    if (toks.length === 0) {
      toks = tokenizeWeighted(q, { stopwords: null });
    }
    const qMap = new Map();
    for (const t of toks) {
      addMaxWeight(qMap, t.term, t.weight);
    }
    return qMap;
  }

  /**
   * Search indexed documents using BM25F + optional boosts + deterministic recency multiplier.
   * Filter is strictly applied BEFORE top-K truncation.
   *
   * @param {string} query
   * @param {{
   *   limit?: number,
   *   filter?: (doc: any) => boolean,
   *   recencyWeight?: number,
   *   recencyHalfLifeHours?: number,
   *   nowMs?: number
   * }} [opts]
   * @returns {Array<{ doc: any, score: number }>}
   */
  search(query, opts = {}) {
    if (this.N === 0) return [];

    const limit =
      typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0
        ? Math.floor(opts.limit)
        : 20;
    const filter = typeof opts.filter === "function" ? opts.filter : null;
    const recencyWeight =
      typeof opts.recencyWeight === "number" &&
      Number.isFinite(opts.recencyWeight) &&
      opts.recencyWeight > 0
        ? opts.recencyWeight
        : 0;
    const halfLifeHours =
      typeof opts.recencyHalfLifeHours === "number" &&
      Number.isFinite(opts.recencyHalfLifeHours) &&
      opts.recencyHalfLifeHours > 0
        ? opts.recencyHalfLifeHours
        : 72;
    const refMs =
      typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs)
        ? opts.nowMs
        : this.maxTimestampMs;

    const q = String(query ?? "").trim();
    if (!q) return [];

    const qLower = q.replace(/\\/g, "/").toLowerCase();
    const qTerms = this._tokenizeQuery(q);
    const scores = new Map();

    // Pre-cache filter pass status per docIdx when needed
    const filterCache = filter ? new Map() : null;
    const passesFilter = (docIdx) => {
      if (!filter) return true;
      let ok = filterCache.get(docIdx);
      if (ok === undefined) {
        ok = Boolean(filter(this.docs[docIdx]));
        filterCache.set(docIdx, ok);
      }
      return ok;
    };

    // 1. Score postings matches via BM25F
    for (const [term, qWeight] of qTerms.entries()) {
      const list = this.postings.get(term);
      if (!list) continue;
      const df = this.df.get(term) || 0;
      const idf = Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
      const coeff = qWeight * idf * (this.k1 + 1);

      for (let j = 0; j < list.length; j++) {
        const { docIdx, normTf } = list[j];
        if (!passesFilter(docIdx)) continue;
        const termScore = coeff * (normTf / (normTf + this.k1));
        scores.set(docIdx, (scores.get(docIdx) || 0) + termScore);
      }
    }

    // 2. Apply exact/substring boosts to postings candidates
    if (this.boostRules.length > 0 && qLower.length >= 2) {
      for (const [docIdx, baseScore] of scores.entries()) {
        const boost = this._computeBoost(docIdx, qLower);
        if (boost > 0) {
          scores.set(docIdx, baseScore + boost);
        }
      }

      // Fallback boost scan for symbol-only queries or when postings yielded fewer than `limit` hits
      if (scores.size < limit) {
        for (let i = 0; i < this.N; i++) {
          if (scores.has(i)) continue;
          if (!passesFilter(i)) continue;
          const boost = this._computeBoost(i, qLower);
          if (boost > 0) {
            scores.set(i, boost);
          }
        }
      }
    }

    // 3. Apply optional deterministic recency multiplier & materialize results
    const ranked = [];
    for (const [docIdx, rawScore] of scores.entries()) {
      if (rawScore <= 0) continue;
      let finalScore = rawScore;
      const ts = this.timestamps[docIdx];
      if (recencyWeight > 0 && refMs !== null && ts !== null) {
        const ageHours = Math.max(0, (refMs - ts) / 3_600_000);
        const mult = 1 + recencyWeight * Math.pow(2, -ageHours / halfLifeHours);
        finalScore = rawScore * mult;
      }
      ranked.push({
        docIdx,
        doc: this.docs[docIdx],
        score: round3(finalScore),
        ts: ts === null ? -Infinity : ts,
        id: this.ids[docIdx],
      });
    }

    // Deterministic tie-breaking: score desc -> timestamp desc -> docIdx desc -> id asc
    ranked.sort(
      (a, b) =>
        b.score - a.score ||
        b.ts - a.ts ||
        b.docIdx - a.docIdx ||
        a.id.localeCompare(b.id)
    );

    return ranked.slice(0, limit).map(({ doc, score }) => ({ doc, score }));
  }
}
