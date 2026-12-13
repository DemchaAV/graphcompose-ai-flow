/**
 * Safe, zero-dependency Java method-level extraction and splicing for
 * `restore-component`.
 *
 * Scans Java source lexically (skipping line comments, block comments,
 * Javadoc, string literals, Java text blocks, and char literals), verifies
 * whole-file brace and parenthesis balance, locates top-level class-body
 * methods (brace depth 1 inside a top-level class, record, enum, or
 * interface), and splices a single target method — including its leading
 * Javadoc and annotations — from `source` into `draft` without disturbing
 * sibling methods, fields, constants, imports, or line endings.
 */

export type JavaTokenKind =
  | 'ident'
  | 'number'
  | 'string'
  | 'text_block'
  | 'char'
  | 'line_comment'
  | 'block_comment'
  | 'javadoc'
  | 'punct';

interface JavaToken {
  kind: JavaTokenKind;
  value: string;
  start: number;
  end: number;
}

interface CodeTokenRef {
  token: JavaToken;
  allIndex: number;
}

export interface JavaMethodDeclaration {
  /** Declared Java method name (e.g. `renderHeader`). */
  name: string;
  /** Name of the top-level type whose body declares the method. */
  typeName: string;
  /** Start offset in the source string (including leading Javadoc/annotations and line indent if applicable). */
  start: number;
  /** End offset in the source string (immediately after the method's closing `}`). */
  end: number;
  /** Whether only horizontal whitespace precedes the method's first token on its starting line. */
  hasLeadingIndentOnly: boolean;
  /** Horizontal whitespace on the starting line before the first token, when `hasLeadingIndentOnly` is true. */
  leadingIndent: string;
  /** Exact source slice from `start` to `end`. */
  text: string;
}

export interface RestoreJavaMethodOptions {
  /** Human-readable label for the draft file in error messages. */
  draftLabel?: string;
  /** Human-readable label for the source file in error messages. */
  sourceLabel?: string;
}

export interface RestoreJavaMethodResult {
  /** Patched Java source for the draft revision. */
  content: string;
  /** Resolved Java method name that was replaced (e.g. `renderHeader`). */
  methodName: string;
  /** The replaced method declaration in the draft. */
  draftMethod: JavaMethodDeclaration;
  /** The source method declaration spliced in. */
  sourceMethod: JavaMethodDeclaration;
}

export class JavaMethodRestoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JavaMethodRestoreError';
  }
}

const METHOD_MODIFIERS = new Set([
  'public',
  'private',
  'protected',
  'static',
  'final',
  'abstract',
  'synchronized',
  'native',
  'strictfp',
  'default',
  'sealed',
]);

const TYPE_KEYWORDS = new Set(['class', 'interface', 'enum', 'record']);

const DISALLOWED_METHOD_NAMES = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'try',
  'synchronized',
  'else',
  'do',
  'return',
  'new',
  'class',
  'interface',
  'enum',
  'record',
  'throws',
  'throw',
  'assert',
  'case',
  'default',
  'super',
  'this',
  'void',
  'static',
  'final',
  'public',
  'private',
  'protected',
  'abstract',
  'native',
  'strictfp',
  'transient',
  'volatile',
  'extends',
  'implements',
  'package',
  'import',
  'instanceof',
  'boolean',
  'byte',
  'char',
  'short',
  'int',
  'long',
  'float',
  'double',
  'true',
  'false',
  'null',
  'break',
  'continue',
  'finally',
  'goto',
  'const',
]);

const DISALLOWED_RETURN_TYPE_STARTS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'try',
  'else',
  'do',
  'return',
  'new',
  'throw',
  'throws',
  'case',
  'break',
  'continue',
  'finally',
  'assert',
  'package',
  'import',
]);

const VALID_JAVA_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Convert a component/region name (e.g. `header`, `Header`, `work-experience`,
 * `work_experience`, `WorkExperience`) into the GraphCompose render method
 * naming convention (`renderHeader`, `renderWorkExperience`).
 *
 * Returns `null` when `componentName` already starts with `render` or cannot
 * form a valid Java identifier.
 */
export function regionNameToRenderMethod(componentName: string): string | null {
  const trimmed = componentName.trim();
  if (trimmed.length === 0 || trimmed.startsWith('render')) {
    return null;
  }
  const parts = trimmed.split(/[-_\s]+/).filter(Boolean);
  if (parts.length === 0) {
    return null;
  }
  const pascal = parts.map((part) => part[0]!.toUpperCase() + part.slice(1)).join('');
  const candidate = `render${pascal}`;
  return VALID_JAVA_IDENTIFIER_RE.test(candidate) ? candidate : null;
}

function lineNumberAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  ) {
    return true;
  }
  return code > 127 && /\p{L}/u.test(ch);
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  ) {
    return true;
  }
  return code > 127 && /[\p{L}\p{N}]/u.test(ch);
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function tokenizeJava(source: string, label: string): JavaToken[] {
  const tokens: JavaToken[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i]!;

    if (isWhitespace(ch)) {
      i++;
      continue;
    }

    // Single-line comment
    if (ch === '/' && source[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n' && source[i] !== '\r') {
        i++;
      }
      tokens.push({ kind: 'line_comment', value: source.slice(start, i), start, end: i });
      continue;
    }

    // Block comment or Javadoc
    if (ch === '/' && source[i + 1] === '*') {
      const start = i;
      const close = source.indexOf('*/', i + 2);
      if (close === -1) {
        throw new JavaMethodRestoreError(
          `unterminated block comment in ${label} at line ${lineNumberAt(source, start)}`,
        );
      }
      const end = close + 2;
      const isJavadoc = source.startsWith('/**', start) && end - start > 4;
      tokens.push({
        kind: isJavadoc ? 'javadoc' : 'block_comment',
        value: source.slice(start, end),
        start,
        end,
      });
      i = end;
      continue;
    }

    // Java text block (""" ... """)
    if (ch === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
      const start = i;
      i += 3;
      let closed = false;
      while (i < len) {
        if (source[i] === '\\') {
          if (i + 1 >= len) break;
          if (source[i + 1] === '\r' && source[i + 2] === '\n') {
            i += 3;
          } else {
            i += 2;
          }
          continue;
        }
        if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
          i += 3;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new JavaMethodRestoreError(
          `unterminated text block in ${label} at line ${lineNumberAt(source, start)}`,
        );
      }
      tokens.push({ kind: 'text_block', value: source.slice(start, i), start, end: i });
      continue;
    }

    // String literal ("...")
    if (ch === '"') {
      const start = i;
      i++;
      let closed = false;
      while (i < len) {
        const c = source[i]!;
        if (c === '\\') {
          if (i + 1 >= len || source[i + 1] === '\n' || source[i + 1] === '\r') {
            break;
          }
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          closed = true;
          break;
        }
        if (c === '\n' || c === '\r') {
          break;
        }
        i++;
      }
      if (!closed) {
        throw new JavaMethodRestoreError(
          `unterminated string literal in ${label} at line ${lineNumberAt(source, start)}`,
        );
      }
      tokens.push({ kind: 'string', value: source.slice(start, i), start, end: i });
      continue;
    }

    // Char literal ('...')
    if (ch === "'") {
      const start = i;
      i++;
      let closed = false;
      while (i < len) {
        const c = source[i]!;
        if (c === '\\') {
          if (i + 1 >= len || source[i + 1] === '\n' || source[i + 1] === '\r') {
            break;
          }
          i += 2;
          continue;
        }
        if (c === "'") {
          i++;
          closed = true;
          break;
        }
        if (c === '\n' || c === '\r') {
          break;
        }
        i++;
      }
      if (!closed) {
        throw new JavaMethodRestoreError(
          `unterminated char literal in ${label} at line ${lineNumberAt(source, start)}`,
        );
      }
      tokens.push({ kind: 'char', value: source.slice(start, i), start, end: i });
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source[i]!)) {
        i++;
      }
      tokens.push({ kind: 'ident', value: source.slice(start, i), start, end: i });
      continue;
    }

    // Numeric literal
    if (isDigit(ch)) {
      const start = i;
      i++;
      while (i < len && (isIdentPart(source[i]!) || source[i] === '.')) {
        i++;
      }
      tokens.push({ kind: 'number', value: source.slice(start, i), start, end: i });
      continue;
    }

    // Single-character punctuation / operator
    tokens.push({ kind: 'punct', value: ch, start: i, end: i + 1 });
    i++;
  }

  return tokens;
}

function assertBalancedDelimiters(
  source: string,
  codeTokens: CodeTokenRef[],
  label: string,
): void {
  let braceDepth = 0;
  let parenDepth = 0;

  for (const { token } of codeTokens) {
    if (token.kind !== 'punct') continue;
    if (token.value === '{') {
      braceDepth++;
    } else if (token.value === '}') {
      braceDepth--;
      if (braceDepth < 0) {
        throw new JavaMethodRestoreError(
          `unbalanced braces (unexpected '}') in ${label} at line ${lineNumberAt(source, token.start)}`,
        );
      }
    } else if (token.value === '(') {
      parenDepth++;
    } else if (token.value === ')') {
      parenDepth--;
      if (parenDepth < 0) {
        throw new JavaMethodRestoreError(
          `unbalanced parentheses (unexpected ')') in ${label} at line ${lineNumberAt(source, token.start)}`,
        );
      }
    }
  }

  if (braceDepth !== 0) {
    throw new JavaMethodRestoreError(
      `unbalanced braces (${braceDepth} unclosed '{') in ${label}`,
    );
  }
  if (parenDepth !== 0) {
    throw new JavaMethodRestoreError(
      `unbalanced parentheses (${parenDepth} unclosed '(') in ${label}`,
    );
  }
}

function findMatchingBrace(codeTokens: CodeTokenRef[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < codeTokens.length; i++) {
    const tok = codeTokens[i]!.token;
    if (tok.kind === 'punct' && tok.value === '{') depth++;
    else if (tok.kind === 'punct' && tok.value === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingParen(tokens: JavaToken[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === 'punct' && tok.value === '(') depth++;
    else if (tok.kind === 'punct' && tok.value === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function skipAnnotation(tokens: JavaToken[], atIdx: number): number {
  let idx = atIdx + 1;
  if (idx >= tokens.length || tokens[idx]!.kind !== 'ident') {
    return -1;
  }
  idx++;
  while (
    idx + 1 < tokens.length &&
    tokens[idx]!.kind === 'punct' &&
    tokens[idx]!.value === '.' &&
    tokens[idx + 1]!.kind === 'ident'
  ) {
    idx += 2;
  }
  if (idx < tokens.length && tokens[idx]!.kind === 'punct' && tokens[idx]!.value === '(') {
    const close = findMatchingParen(tokens, idx);
    if (close < 0) return -1;
    idx = close + 1;
  }
  return idx;
}

function skipBalancedAngles(tokens: JavaToken[], openIdx: number): number {
  let angleDepth = 0;
  let parenDepth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== 'punct') continue;
    if (tok.value === '(') {
      parenDepth++;
    } else if (tok.value === ')') {
      parenDepth--;
      if (parenDepth < 0) return -1;
    } else if (parenDepth === 0) {
      if (tok.value === '<') {
        angleDepth++;
      } else if (tok.value === '>') {
        angleDepth--;
        if (angleDepth === 0) return i;
      }
    }
  }
  return -1;
}

/**
 * Inspect the non-comment header tokens of a brace-delimited class-body member
 * (everything between member start and the opening `{` of its body) and return
 * the declared method name if — and only if — it is a Java method declaration.
 */
function classifyMethodHeader(header: JavaToken[]): string | null {
  let idx = 0;

  // 1. Skip leading annotations and modifiers (freely interleaved in Java).
  while (idx < header.length) {
    const tok = header[idx]!;
    if (tok.kind === 'punct' && tok.value === '@') {
      if (header[idx + 1]?.kind === 'ident' && header[idx + 1]!.value === 'interface') {
        return null;
      }
      const next = skipAnnotation(header, idx);
      if (next < 0) return null;
      idx = next;
      continue;
    }
    if (tok.kind === 'ident' && METHOD_MODIFIERS.has(tok.value)) {
      idx++;
      continue;
    }
    if (
      tok.kind === 'ident' &&
      tok.value === 'non' &&
      header[idx + 1]?.kind === 'punct' &&
      header[idx + 1]!.value === '-' &&
      header[idx + 2]?.kind === 'ident' &&
      header[idx + 2]!.value === 'sealed'
    ) {
      idx += 3;
      continue;
    }
    break;
  }

  // Initializer block (`static { ... }` or `{ ... }`)
  if (idx >= header.length) return null;

  // Nested type declaration (`class`, `interface`, `enum`, `record`)
  if (header[idx]!.kind === 'ident' && TYPE_KEYWORDS.has(header[idx]!.value)) {
    return null;
  }

  // 2. Skip optional method-level type parameters `<T extends Foo, U>`
  if (header[idx]!.kind === 'punct' && header[idx]!.value === '<') {
    const closeAngle = skipBalancedAngles(header, idx);
    if (closeAngle < 0) return null;
    idx = closeAngle + 1;
  }

  if (idx >= header.length) return null;

  // Reject control statements or expression starters as return types.
  if (header[idx]!.kind === 'ident' && DISALLOWED_RETURN_TYPE_STARTS.has(header[idx]!.value)) {
    return null;
  }

  // 3. Scan return type + method name up to the parameter list `(`.
  const returnStartIdx = idx;
  let openParenIdx = -1;
  // A return type and a method name are two words: `Type name`. A third word
  // (`Theme theme void name`) means the header swallowed something else, such
  // as a field whose `;` is missing, and must not be taken for a method.
  let previousEndsWord = false;
  let wordBreaks = 0;

  while (idx < header.length) {
    const tok = header[idx]!;
    if (tok.kind === 'punct' && tok.value === '(') {
      openParenIdx = idx;
      break;
    }
    if (tok.kind === 'punct' && tok.value === '@') {
      const next = skipAnnotation(header, idx);
      if (next < 0) return null;
      idx = next;
      previousEndsWord = false;
      continue;
    }
    if (tok.kind === 'punct' && tok.value === '<') {
      const closeAngle = skipBalancedAngles(header, idx);
      if (closeAngle < 0) return null;
      idx = closeAngle + 1;
      previousEndsWord = true;
      continue;
    }
    if (tok.kind === 'punct' && (tok.value === '[' || tok.value === ']' || tok.value === '.')) {
      previousEndsWord = tok.value === ']';
      idx++;
      continue;
    }
    if (tok.kind === 'ident') {
      if (TYPE_KEYWORDS.has(tok.value)) return null;
      if (previousEndsWord && ++wordBreaks > 1) return null;
      previousEndsWord = true;
      idx++;
      continue;
    }
    // Unexpected punctuation before `(` (e.g. `,`, `=`, `-`, `>`, `;`)
    return null;
  }

  if (openParenIdx < 0) return null;

  // Token immediately preceding `(` must be the method name identifier, and
  // there must be at least one return-type token before it (excluding constructors
  // and enum constants).
  const methodNameIdx = openParenIdx - 1;
  if (methodNameIdx <= returnStartIdx) {
    return null;
  }
  const methodNameTok = header[methodNameIdx]!;
  if (methodNameTok.kind !== 'ident' || DISALLOWED_METHOD_NAMES.has(methodNameTok.value)) {
    return null;
  }
  const beforeMethodName = header[methodNameIdx - 1]!;
  if (beforeMethodName.kind === 'punct' && beforeMethodName.value === '.') {
    return null;
  }

  // 4. Skip parameter list `(...)` and validate trailing array brackets / `throws` clause.
  const closeParenIdx = findMatchingParen(header, openParenIdx);
  if (closeParenIdx < 0) return null;

  let tail = closeParenIdx + 1;

  // Optional legacy C-style array brackets after parameters (e.g. `int foo()[] {`)
  while (tail < header.length) {
    if (header[tail]!.kind === 'punct' && header[tail]!.value === '@') {
      const next = skipAnnotation(header, tail);
      if (next < 0) return null;
      tail = next;
      continue;
    }
    if (
      header[tail]!.kind === 'punct' &&
      header[tail]!.value === '[' &&
      header[tail + 1]?.kind === 'punct' &&
      header[tail + 1]!.value === ']'
    ) {
      tail += 2;
      continue;
    }
    break;
  }

  // Optional `throws` clause
  if (tail < header.length) {
    if (!(header[tail]!.kind === 'ident' && header[tail]!.value === 'throws')) {
      return null;
    }
    tail++;
    if (tail >= header.length) return null;

    // Parse comma-separated qualified exception types (with optional annotations).
    let expectType = true;
    while (tail < header.length) {
      if (expectType) {
        while (tail < header.length && header[tail]!.kind === 'punct' && header[tail]!.value === '@') {
          const next = skipAnnotation(header, tail);
          if (next < 0) return null;
          tail = next;
        }
        if (tail >= header.length || header[tail]!.kind !== 'ident') return null;
        tail++;
        while (
          tail + 1 < header.length &&
          header[tail]!.kind === 'punct' &&
          header[tail]!.value === '.' &&
          header[tail + 1]!.kind === 'ident'
        ) {
          tail += 2;
        }
        expectType = false;
      } else {
        if (header[tail]!.kind === 'punct' && header[tail]!.value === ',') {
          tail++;
          expectType = true;
        } else {
          return null;
        }
      }
    }
    if (expectType) return null;
  }

  return methodNameTok.value;
}

function parseTypeBodyMethods(
  source: string,
  allTokens: JavaToken[],
  codeTokens: CodeTokenRef[],
  bodyStart: number,
  bodyEnd: number,
  typeName: string,
  out: JavaMethodDeclaration[],
): void {
  let i = bodyStart;

  while (i < bodyEnd) {
    // Skip empty declarations `;` and enum-constant separators `,`
    while (
      i < bodyEnd &&
      codeTokens[i]!.token.kind === 'punct' &&
      (codeTokens[i]!.token.value === ';' || codeTokens[i]!.token.value === ',')
    ) {
      i++;
    }
    if (i >= bodyEnd) break;

    const memberStartIdx = i;
    let parenDepth = 0;
    let sawEqualsAtTop = false;
    let bodyOpenIdx = -1;
    let memberEndIdx = -1;

    while (i < bodyEnd) {
      const tok = codeTokens[i]!.token;
      if (tok.kind === 'punct' && tok.value === '(') {
        parenDepth++;
        i++;
        continue;
      }
      if (tok.kind === 'punct' && tok.value === ')') {
        parenDepth--;
        i++;
        continue;
      }
      if (parenDepth === 0) {
        if (tok.kind === 'punct' && tok.value === '=') {
          sawEqualsAtTop = true;
          i++;
          continue;
        }
        if (tok.kind === 'punct' && tok.value === ';') {
          i++;
          break;
        }
        if (tok.kind === 'punct' && tok.value === '{') {
          const closeIdx = findMatchingBrace(codeTokens, i);
          if (closeIdx < 0 || closeIdx >= bodyEnd) {
            return;
          }
          if (sawEqualsAtTop) {
            // Skip `{ ... }` inside a field initializer (array literal, lambda, anonymous class)
            i = closeIdx + 1;
            continue;
          }
          bodyOpenIdx = i;
          memberEndIdx = closeIdx;
          i = closeIdx + 1;
          break;
        }
      }
      i++;
    }

    if (bodyOpenIdx < 0 || memberEndIdx < 0) {
      continue;
    }

    const headerTokens = codeTokens
      .slice(memberStartIdx, bodyOpenIdx)
      .map((ref) => ref.token);
    const methodName = classifyMethodHeader(headerTokens);
    if (!methodName) {
      continue;
    }

    // Include immediately preceding Javadoc (`/** ... */`) if no other token intervenes.
    const firstCodeAllIdx = codeTokens[memberStartIdx]!.allIndex;
    let rawStart = allTokens[firstCodeAllIdx]!.start;
    if (firstCodeAllIdx > 0 && allTokens[firstCodeAllIdx - 1]!.kind === 'javadoc') {
      rawStart = allTokens[firstCodeAllIdx - 1]!.start;
    }

    let lineStart = rawStart;
    while (lineStart > 0 && source[lineStart - 1] !== '\n' && source[lineStart - 1] !== '\r') {
      lineStart--;
    }
    const prefixOnLine = source.slice(lineStart, rawStart);
    const hasLeadingIndentOnly = /^[ \t]*$/.test(prefixOnLine);
    const start = hasLeadingIndentOnly ? lineStart : rawStart;
    const end = codeTokens[memberEndIdx]!.token.end;

    out.push({
      name: methodName,
      typeName,
      start,
      end,
      hasLeadingIndentOnly,
      leadingIndent: hasLeadingIndentOnly ? prefixOnLine : '',
      text: source.slice(start, end),
    });
  }
}

/**
 * Parse top-level class-body methods (brace depth 1 inside top-level
 * `class`, `record`, `enum`, or `interface` declarations).
 *
 * Throws `JavaMethodRestoreError` on unbalanced braces/parentheses or
 * unterminated strings, char literals, text blocks, or block comments.
 */
export function parseTopLevelJavaMethods(
  source: string,
  label = 'Java source',
): JavaMethodDeclaration[] {
  const allTokens = tokenizeJava(source, label);
  const codeTokens: CodeTokenRef[] = [];
  for (let idx = 0; idx < allTokens.length; idx++) {
    const token = allTokens[idx]!;
    if (
      token.kind !== 'line_comment' &&
      token.kind !== 'block_comment' &&
      token.kind !== 'javadoc'
    ) {
      codeTokens.push({ token, allIndex: idx });
    }
  }

  assertBalancedDelimiters(source, codeTokens, label);

  const methods: JavaMethodDeclaration[] = [];
  let i = 0;

  while (i < codeTokens.length) {
    const headerStart = i;
    let parenDepth = 0;
    let angleDepth = 0;
    let typeKeyword: string | null = null;
    let typeName = '';

    while (i < codeTokens.length) {
      const tok = codeTokens[i]!.token;
      if (tok.kind === 'punct' && tok.value === '(') {
        parenDepth++;
        i++;
        continue;
      }
      if (tok.kind === 'punct' && tok.value === ')') {
        parenDepth--;
        i++;
        continue;
      }
      if (parenDepth === 0) {
        if (tok.kind === 'punct' && tok.value === '<') {
          angleDepth++;
          i++;
          continue;
        }
        if (tok.kind === 'punct' && tok.value === '>' && angleDepth > 0) {
          angleDepth--;
          i++;
          continue;
        }
        if (angleDepth === 0) {
          if (tok.kind === 'punct' && tok.value === ';') {
            i++;
            break;
          }
          if (tok.kind === 'punct' && tok.value === '{') {
            const closeIdx = findMatchingBrace(codeTokens, i);
            if (closeIdx < 0) {
              // Leaving `i` on this `{` would re-scan it forever; refuse instead.
              throw new JavaMethodRestoreError(
                `unbalanced braces (no closing '}' for '{' at line ${lineNumberAt(source, tok.start)}) in ${label}`,
              );
            }
            if (typeKeyword && typeKeyword !== '@interface') {
              parseTypeBodyMethods(source, allTokens, codeTokens, i + 1, closeIdx, typeName, methods);
            }
            i = closeIdx + 1;
            break;
          }
          if (!typeKeyword && tok.kind === 'ident' && TYPE_KEYWORDS.has(tok.value)) {
            const prev = i > headerStart ? codeTokens[i - 1]!.token : null;
            if (tok.value === 'interface' && prev?.kind === 'punct' && prev.value === '@') {
              typeKeyword = '@interface';
            } else {
              typeKeyword = tok.value;
            }
            const nameTok = codeTokens[i + 1]?.token;
            typeName = nameTok?.kind === 'ident' ? nameTok.value : '';
          }
        }
      }
      i++;
    }
  }

  return methods;
}

/**
 * The line ending a text mostly uses: CRLF when CRLF lines are at least as
 * many as bare LF lines, LF otherwise, or `null` when the text has no line break.
 */
function dominantEol(text: string): '\r\n' | '\n' | null {
  const crlf = text.split('\r\n').length - 1;
  const lf = text.split('\n').length - 1 - crlf;
  if (crlf === 0 && lf === 0) return null;
  return crlf >= lf ? '\r\n' : '\n';
}

function formatAvailableMethods(methods: JavaMethodDeclaration[]): string {
  if (methods.length === 0) return '(none)';
  return Array.from(new Set(methods.map((m) => m.name))).join(', ');
}

/**
 * Extract the target method from `sourceJava` and splice it over the matching
 * method in `draftJava`, preserving all other methods, fields, constants,
 * imports, and line endings: the restored method is written with the line
 * endings of the draft method it replaces (CRLF or LF).
 *
 * Fails closed with `JavaMethodRestoreError` when either file has syntax/balance
 * issues, the target method is missing from either file, or the target method is
 * overloaded (ambiguous) in either file.
 */
export function restoreJavaMethod(
  draftJava: string,
  sourceJava: string,
  componentName: string,
  options: RestoreJavaMethodOptions = {},
): RestoreJavaMethodResult {
  const trimmedName = componentName.trim();
  if (!trimmedName) {
    throw new JavaMethodRestoreError('component name must be non-empty');
  }

  const draftLabel = options.draftLabel ?? 'draft template';
  const sourceLabel = options.sourceLabel ?? 'source template';

  const draftMethods = parseTopLevelJavaMethods(draftJava, draftLabel);
  const sourceMethods = parseTopLevelJavaMethods(sourceJava, sourceLabel);

  const exactDraft = draftMethods.filter((m) => m.name === trimmedName);
  const exactSource = sourceMethods.filter((m) => m.name === trimmedName);

  let targetName = trimmedName;
  let matchedDraft = exactDraft;
  let matchedSource = exactSource;

  if (exactDraft.length === 0 && exactSource.length === 0) {
    const derived = regionNameToRenderMethod(trimmedName);
    if (derived) {
      targetName = derived;
      matchedDraft = draftMethods.filter((m) => m.name === derived);
      matchedSource = sourceMethods.filter((m) => m.name === derived);
    }
  }

  const nameDesc =
    targetName === trimmedName
      ? `"${trimmedName}"`
      : `"${trimmedName}" (resolved to method "${targetName}")`;

  if (matchedSource.length === 0) {
    throw new JavaMethodRestoreError(
      `component method ${nameDesc} not found in ${sourceLabel}. Only a method can be restored; for constants or other non-method regions use undo or edit the draft. Declared methods: ${formatAvailableMethods(sourceMethods)}`,
    );
  }
  if (matchedSource.length > 1) {
    throw new JavaMethodRestoreError(
      `component method ${nameDesc} is ambiguous in ${sourceLabel}: declared ${matchedSource.length} times (overloads, or one per top-level type)`,
    );
  }
  if (matchedDraft.length === 0) {
    throw new JavaMethodRestoreError(
      `component method ${nameDesc} not found in ${draftLabel}. Only a method can be restored; for constants or other non-method regions use undo or edit the draft. Declared methods: ${formatAvailableMethods(draftMethods)}`,
    );
  }
  if (matchedDraft.length > 1) {
    throw new JavaMethodRestoreError(
      `component method ${nameDesc} is ambiguous in ${draftLabel}: declared ${matchedDraft.length} times (overloads, or one per top-level type)`,
    );
  }

  const draftMethod = matchedDraft[0]!;
  const sourceMethod = matchedSource[0]!;
  if (draftMethod.typeName !== sourceMethod.typeName) {
    throw new JavaMethodRestoreError(
      `component method ${nameDesc} is declared in type ${sourceMethod.typeName} in ${sourceLabel} but in type ${draftMethod.typeName} in ${draftLabel}; refusing to move it between types`,
    );
  }

  // The restored method follows the line endings of the draft method it
  // replaces, so a file that mixes CRLF and LF keeps each region as it was.
  // Source text already in that convention is kept byte for byte.
  const draftEol = dominantEol(draftMethod.text) ?? dominantEol(draftJava) ?? '\n';
  const sourceEol = dominantEol(sourceMethod.text);
  let replacement =
    sourceEol === null || sourceEol === draftEol
      ? sourceMethod.text
      : sourceMethod.text.replace(/\r\n|\r|\n/g, draftEol);

  if (!draftMethod.hasLeadingIndentOnly && sourceMethod.hasLeadingIndentOnly) {
    replacement = replacement.replace(/^[ \t]+/, '');
  } else if (draftMethod.hasLeadingIndentOnly && !sourceMethod.hasLeadingIndentOnly) {
    replacement = draftMethod.leadingIndent + replacement;
  }

  const content =
    draftJava.slice(0, draftMethod.start) + replacement + draftJava.slice(draftMethod.end);

  return {
    content,
    methodName: targetName,
    draftMethod,
    sourceMethod,
  };
}
