export interface EnvEntry {
  key: string;
  value: string;
}

/** Keys chamber accepts (letters, digits, `_`, `-`, `.`), not starting with a digit/dash/dot. */
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export function isValidSecretKey(key: string): boolean {
  return KEY_RE.test(key);
}

function unescapeDoubleQuoted(s: string): string {
  return s.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "r" ? "\r" : c));
}

/**
 * Strictly parse pasted dotenv-style text (`KEY=VALUE` per line, optional `export `,
 * `#` comments, single/double-quoted values, double-quoted values may span lines).
 *
 * Returns `null` if any non-comment line is not a valid `KEY=VALUE` pair, so that
 * arbitrary text (e.g. a PEM blob pasted into the value field) is never misread as
 * a list of secrets. Later duplicates of a key win.
 */
export function parseEnvText(text: string): EnvEntry[] | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const byKey = new Map<string, string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;

    const body = line.replace(/^export\s+/, "");
    const eq = body.indexOf("=");
    if (eq <= 0) return null;

    const key = body.slice(0, eq).trim();
    if (!isValidSecretKey(key)) return null;

    let raw = body.slice(eq + 1).trim();
    let value: string;

    if (raw.startsWith('"')) {
      // Find the closing unescaped quote, possibly on a later line.
      const closing = (s: string) => {
        for (let j = 1; j < s.length; j++) {
          if (s[j] === "\\") j++;
          else if (s[j] === '"') return j;
        }
        return -1;
      };
      let end = closing(raw);
      while (end === -1 && i + 1 < lines.length) {
        raw += "\n" + lines[++i];
        end = closing(raw);
      }
      if (end === -1) return null;
      value = unescapeDoubleQuoted(raw.slice(1, end));
    } else if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1);
      if (end === -1) return null;
      value = raw.slice(1, end);
    } else {
      // Unquoted: drop an inline comment that is preceded by whitespace.
      value = raw.replace(/\s+#.*$/, "");
    }

    byKey.delete(key);
    byKey.set(key, value);
  }

  return Array.from(byKey, ([key, value]) => ({ key, value }));
}
