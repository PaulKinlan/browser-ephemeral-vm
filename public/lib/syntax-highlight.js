const JS_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "else",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "null",
  "of",
  "return",
  "switch",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "var",
  "while",
]);

const WAT_KEYWORDS = new Set([
  "module",
  "memory",
  "func",
  "export",
  "import",
  "param",
  "result",
  "local",
  "global",
  "block",
  "loop",
  "if",
  "then",
  "else",
  "end",
  "br",
  "br_if",
  "return",
  "call",
  "i32",
  "i64",
  "f32",
  "f64",
]);

/**
 * Push a token while coercing empty strings away and merging adjacent tokens
 * of the same type so the resulting DOM stays compact.
 * @param {Array<{ type: string, value: string }>} tokens
 * @param {string} type
 * @param {string} value
 */
function pushToken(tokens, type, value) {
  if (!value) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === type) {
    last.value += value;
  } else {
    tokens.push({ type, value });
  }
}

function readQuoted(src, start, quoteChar) {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += Math.min(2, src.length - i);
      continue;
    }
    if (ch === quoteChar) {
      return i + 1;
    }
    if (quoteChar !== "`" && ch === "\n") {
      return i;
    }
    i += 1;
  }
  return src.length;
}

function tryTokenizeHtmlTag(src, start) {
  if (src[start] !== "<") return null;
  let i = start + 1;
  const isClosing = src[i] === "/";
  if (isClosing) i += 1;

  if (i >= src.length || !/[A-Za-z]/.test(src[i])) return null;
  while (i < src.length && /[A-Za-z0-9-]/.test(src[i])) i += 1;

  if (start > 0 && /[A-Za-z0-9_$]/.test(src[start - 1])) return null;

  const out = [];
  out.push({ type: "tag", value: src.slice(start, i) });

  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n" || ch === "\r") return null;
    if (ch === " " || ch === "\t") {
      const wsStart = i;
      while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
      out.push({ type: "plain", value: src.slice(wsStart, i) });
      continue;
    }
    if (ch === ">") {
      out.push({ type: "tag", value: ">" });
      return { end: i + 1, tokens: out };
    }
    if (ch === "/" && src[i + 1] === ">") {
      out.push({ type: "tag", value: "/>" });
      return { end: i + 2, tokens: out };
    }
    if (!isClosing && /[A-Za-z_:]/.test(ch)) {
      const attrStart = i;
      while (i < src.length && /[A-Za-z0-9_.:-]/.test(src[i])) i += 1;
      out.push({ type: "attr", value: src.slice(attrStart, i) });
      while (i < src.length && (src[i] === " " || src[i] === "\t")) {
        out.push({ type: "plain", value: src[i] });
        i += 1;
      }
      if (src[i] === "=") {
        out.push({ type: "plain", value: "=" });
        i += 1;
        while (i < src.length && (src[i] === " " || src[i] === "\t")) {
          out.push({ type: "plain", value: src[i] });
          i += 1;
        }
        const valCh = src[i];
        if (valCh === '"' || valCh === "'") {
          const endStr = readQuoted(src, i, valCh);
          out.push({ type: "str", value: src.slice(i, endStr) });
          i = endStr;
        } else {
          const valStart = i;
          while (i < src.length && /[A-Za-z0-9_.:/-]/.test(src[i])) i += 1;
          if (i === valStart) return null;
          out.push({ type: "str", value: src.slice(valStart, i) });
        }
      }
      continue;
    }
    return null;
  }
  return null;
}

function tokenizeJsAndMarkup(src) {
  const tokens = [];
  let i = 0;

  while (i < src.length) {
    if (src.startsWith("<!--", i)) {
      const close = src.indexOf("-->", i + 4);
      const end = close === -1 ? src.length : close + 3;
      pushToken(tokens, "cm", src.slice(i, end));
      i = end;
      continue;
    }

    if (src[i] === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      const end = nl === -1 ? src.length : nl;
      pushToken(tokens, "cm", src.slice(i, end));
      i = end;
      continue;
    }

    if (src[i] === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      const end = close === -1 ? src.length : close + 2;
      pushToken(tokens, "cm", src.slice(i, end));
      i = end;
      continue;
    }

    if (src[i] === '"' || src[i] === "'" || src[i] === "`") {
      const end = readQuoted(src, i, src[i]);
      pushToken(tokens, "str", src.slice(i, end));
      i = end;
      continue;
    }

    if (src[i] === "<") {
      const parsedTag = tryTokenizeHtmlTag(src, i);
      if (parsedTag) {
        for (const t of parsedTag.tokens) {
          pushToken(tokens, t.type, t.value);
        }
        i = parsedTag.end;
        continue;
      }
      pushToken(tokens, "plain", "<");
      i += 1;
      continue;
    }

    if (
      /[0-9]/.test(src[i]) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))
    ) {
      const slice = src.slice(i);
      const numMatch = slice.match(/^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)/);
      if (numMatch) {
        pushToken(tokens, "num", numMatch[0]);
        i += numMatch[0].length;
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(src[i])) {
      const slice = src.slice(i);
      const idMatch = slice.match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      if (idMatch) {
        const word = idMatch[0];
        const nextChar = src[i + word.length];
        if (JS_KEYWORDS.has(word)) {
          pushToken(tokens, "kw", word);
        } else if (nextChar === "(") {
          pushToken(tokens, "fn", word);
        } else {
          pushToken(tokens, "plain", word);
        }
        i += word.length;
        continue;
      }
    }

    pushToken(tokens, "plain", src[i]);
    i += 1;
  }

  return tokens;
}

function tokenizeWat(src) {
  const tokens = [];
  let i = 0;

  while (i < src.length) {
    // WAT line comment ;; ...
    if (src[i] === ";" && src[i + 1] === ";") {
      const nl = src.indexOf("\n", i + 2);
      const end = nl === -1 ? src.length : nl;
      pushToken(tokens, "cm", src.slice(i, end));
      i = end;
      continue;
    }

    // Metadata header labels at start of line (Binary size:, Magic + version:, Exports:)
    if (i === 0 || src[i - 1] === "\n") {
      const metaMatch = src
        .slice(i)
        .match(/^(Binary size:|Magic \+ version:|Exports:)/);
      if (metaMatch) {
        pushToken(tokens, "hdr", metaMatch[0]);
        i += metaMatch[0].length;
        continue;
      }
    }

    // Quoted strings
    if (src[i] === '"') {
      const end = readQuoted(src, i, '"');
      pushToken(tokens, "str", src.slice(i, end));
      i = end;
      continue;
    }

    // WAT $identifiers ($steps, $fuel, $exit, $step)
    if (src[i] === "$" && /[A-Za-z0-9_.-]/.test(src[i + 1] || "")) {
      const idMatch = src.slice(i).match(/^\$[A-Za-z0-9_.-]+/);
      if (idMatch) {
        pushToken(tokens, "attr", idMatch[0]);
        i += idMatch[0].length;
        continue;
      }
    }

    // Dotted WebAssembly instructions (i32.ge_s, local.get, i32.store8, etc.)
    if (/[a-z]/.test(src[i]) && (i === 0 || !/[A-Za-z0-9_.$]/.test(src[i - 1]))) {
      const opMatch = src.slice(i).match(/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+/);
      if (opMatch) {
        pushToken(tokens, "fn", opMatch[0]);
        i += opMatch[0].length;
        continue;
      }

      const wordMatch = src.slice(i).match(/^[a-z][a-z0-9_]*/);
      if (wordMatch) {
        const word = wordMatch[0];
        if (word === "unreachable") {
          pushToken(tokens, "deny", word);
        } else if (WAT_KEYWORDS.has(word)) {
          pushToken(tokens, "kw", word);
        } else {
          pushToken(tokens, "plain", word);
        }
        i += word.length;
        continue;
      }
    }

    // Numbers & hex
    if (/[0-9]/.test(src[i]) && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
      const numMatch = src.slice(i).match(/^(?:0x[0-9a-fA-F]+|\d+)/);
      if (numMatch) {
        pushToken(tokens, "num", numMatch[0]);
        i += numMatch[0].length;
        continue;
      }
    }

    pushToken(tokens, "plain", src[i]);
    i += 1;
  }

  return tokens;
}

function tokenizeJson(src) {
  const tokens = [];
  let i = 0;

  while (i < src.length) {
    if (src[i] === '"') {
      const end = readQuoted(src, i, '"');
      const raw = src.slice(i, end);
      let j = end;
      while (j < src.length && (src[j] === " " || src[j] === "\t")) j += 1;
      if (src[j] === ":") {
        pushToken(tokens, "key", raw);
      } else {
        const inner = raw.slice(1, -1);
        if (inner === "completed" || inner === "ok") {
          pushToken(tokens, "ok", raw);
        } else if (inner === "trap" || inner === "error") {
          pushToken(tokens, "deny", raw);
        } else {
          pushToken(tokens, "str", raw);
        }
      }
      i = end;
      continue;
    }

    if (
      (src[i] === "-" && /[0-9]/.test(src[i + 1] || "")) ||
      /[0-9]/.test(src[i])
    ) {
      const numMatch = src
        .slice(i)
        .match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (numMatch) {
        pushToken(tokens, "num", numMatch[0]);
        i += numMatch[0].length;
        continue;
      }
    }

    if (/[a-z]/.test(src[i]) && (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]))) {
      const kwMatch = src.slice(i).match(/^(?:true|false|null)\b/);
      if (kwMatch) {
        pushToken(tokens, "kw", kwMatch[0]);
        i += kwMatch[0].length;
        continue;
      }
    }

    pushToken(tokens, "plain", src[i]);
    i += 1;
  }

  return tokens;
}

const WIRE_INLINE_PATTERN =
  /(===[^=\n]+===|\[[^\n\]]+\]|"(?:[^"\\]|\\.)*"|0x[0-9a-fA-F]+|\b(?:TRAP DETECTED|RuntimeError|WebAssembly\.RuntimeError|WORKER ERROR|HOST -> WORKER|WORKER -> HOST|GET|HEAD|POST|200 OK|200|404|405|500|unreachable)\b|vm-ckpt-[a-z0-9-]+\.bin|\/api\/[a-z0-9/_-]+)/g;

function classifyWireMatch(text) {
  if (text.startsWith("===") || text.startsWith("[")) return "cm";
  if (text.startsWith('"') || text.startsWith("/api/") || text.startsWith("vm-ckpt-")) {
    return "str";
  }
  if (text.startsWith("0x")) return "num";
  if (
    text === "TRAP DETECTED" ||
    text === "RuntimeError" ||
    text === "WebAssembly.RuntimeError" ||
    text === "WORKER ERROR" ||
    text === "unreachable" ||
    text === "404" ||
    text === "405" ||
    text === "500"
  ) {
    return "deny";
  }
  if (text === "200 OK" || text === "200" || text === "WORKER -> HOST") {
    return "ok";
  }
  if (text === "HOST -> WORKER" || text === "GET" || text === "HEAD" || text === "POST") {
    return "kw";
  }
  return "plain";
}

function tokenizeWireLine(tokens, line) {
  // Classic hex dump row: `0000  25 42 ...  |...|`
  const hexRowMatch = line.match(/^([0-9a-fA-F]{4})(\s+)([0-9a-fA-F ]+?)(\s+)(\|.*\|)$/);
  if (hexRowMatch) {
    pushToken(tokens, "num", hexRowMatch[1]);
    pushToken(tokens, "plain", hexRowMatch[2]);
    pushToken(tokens, "attr", hexRowMatch[3]);
    pushToken(tokens, "plain", hexRowMatch[4]);
    pushToken(tokens, "str", hexRowMatch[5]);
    return;
  }

  let cursor = 0;
  const headerMatch = line.match(/^(\s*)((?:Content-Security-Policy|Cache-Control|Content-Type|Total delta|Contiguous ranges):)/);
  if (headerMatch) {
    pushToken(tokens, "plain", headerMatch[1]);
    pushToken(tokens, "hdr", headerMatch[2]);
    cursor = headerMatch[0].length;
  }

  const rest = line.slice(cursor);
  WIRE_INLINE_PATTERN.lastIndex = 0;
  let lastIdx = 0;
  let match;
  while ((match = WIRE_INLINE_PATTERN.exec(rest)) !== null) {
    if (match.index > lastIdx) {
      pushToken(tokens, "plain", rest.slice(lastIdx, match.index));
    }
    pushToken(tokens, classifyWireMatch(match[0]), match[0]);
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < rest.length) {
    pushToken(tokens, "plain", rest.slice(lastIdx));
  }
}

function tokenizeWire(src) {
  const tokens = [];
  const lines = src.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (idx > 0) pushToken(tokens, "plain", "\n");
    tokenizeWireLine(tokens, lines[idx]);
  }
  return tokens;
}

export function detectLanguage(source) {
  const src = String(source ?? "");
  const trimmed = src.trim();
  if (!trimmed) return "plain";

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      if (trimmed.startsWith("{") && /^\{\s*(?:"[^"]+"\s*:|\})/.test(trimmed)) {
        return "json";
      }
    }
  }

  if (src.includes("(module") || src.includes(";;") || /\b(?:i32|local)\.[a-z0-9_]+/.test(src)) {
    return "wat";
  }

  if (
    src.includes("HOST -> WORKER") ||
    src.includes("WORKER -> HOST") ||
    src.includes("[Last Operation Delta]") ||
    src.includes("[Linear Memory Window") ||
    src.includes("TRAP DETECTED:") ||
    src.includes("=== GET /api/presets")
  ) {
    return "wire";
  }

  if (
    /(?:^|\n)\s*(?:export\s|import\s|const\s|let\s|async\s|function\s|await\s|\/\/|<!--|<[A-Za-z][A-Za-z0-9-]*[\s>])/.test(
      src
    )
  ) {
    return "js";
  }

  return "plain";
}

/**
 * Tokenize source text losslessly for CSP-safe span-based highlighting.
 * @param {string} source
 * @param {"auto" | "js" | "wat" | "json" | "wire" | "plain"} [language]
 * @returns {Array<{ type: string, value: string }>}
 */
export function tokenizeCode(source, language = "auto") {
  const src = String(source ?? "");
  if (!src) return [];
  const lang = language === "auto" ? detectLanguage(src) : language;
  if (lang === "json") return tokenizeJson(src);
  if (lang === "wat") return tokenizeWat(src);
  if (lang === "wire") return tokenizeWire(src);
  if (lang === "js") return tokenizeJsAndMarkup(src);
  return [{ type: "plain", value: src }];
}

/**
 * Highlight a <code> element in place using DocumentFragment and text nodes only.
 * @param {HTMLElement | null} codeEl
 * @param {string | null} [sourceText]
 * @param {"auto" | "js" | "wat" | "json" | "wire" | "plain"} [language]
 */
export function highlightElement(codeEl, sourceText, language = "auto") {
  if (!codeEl) return;
  const text =
    sourceText === undefined || sourceText === null
      ? codeEl.textContent ?? ""
      : String(sourceText);
  const effectiveLang =
    language === "auto"
      ? /** @type {"auto" | "js" | "wat" | "json" | "wire" | "plain"} */ (
          codeEl.dataset?.lang || "auto"
        )
      : language;
  const tokens = tokenizeCode(text, effectiveLang);
  const doc = codeEl.ownerDocument;
  const fragment = doc.createDocumentFragment();

  for (const token of tokens) {
    if (token.type === "plain") {
      fragment.appendChild(doc.createTextNode(token.value));
    } else {
      const span = doc.createElement("span");
      span.className = `hl-${token.type}`;
      span.textContent = token.value;
      fragment.appendChild(span);
    }
  }

  codeEl.replaceChildren(fragment);
  if (codeEl.dataset) {
    codeEl.dataset.highlighted = "true";
  }
}
