import * as cheerio from 'cheerio';
import { UpstreamError } from '../errors/AppError.js';

/**
 * Safely locates a JS variable declaration (`var|let|const <varName> = ...`) inside
 * inline `<script>` tags and parses its balanced `[...]` or `{...}` JSON literal.
 * Returns `undefined` if the variable is not declared in any script tag.
 */
export function extractJsVarJson(html: string, varName: string): unknown {
  const $ = cheerio.load(html);
  const escapedName = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declarationRe = new RegExp(`(?:var|let|const)\\s+${escapedName}\\s*=\\s*`, 'g');

  let foundLiteral: string | null = null;

  $('script').each((_idx, el) => {
    if (foundLiteral !== null) {
      return false;
    }
    const scriptText = $(el).text();
    if (!scriptText) {
      return;
    }

    declarationRe.lastIndex = 0;
    const match = declarationRe.exec(scriptText);
    if (!match) {
      return;
    }

    const startIndex = match.index + match[0].length;
    const extracted = sliceBalancedJsonLiteral(scriptText, startIndex);
    if (extracted !== null) {
      foundLiteral = extracted;
      return false;
    }
  });

  if (foundLiteral === null) {
    return undefined;
  }

  try {
    return JSON.parse(foundLiteral);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new UpstreamError(
      `Failed to parse embedded variable "${varName}": ${detail}`,
      'UPSTREAM_PARSE_ERROR',
    );
  }
}

function sliceBalancedJsonLiteral(source: string, startIndex: number): string | null {
  let index = startIndex;
  while (index < source.length && /\s/.test(source[index] ?? '')) {
    index += 1;
  }

  const opening = source[index];
  if (opening !== '[' && opening !== '{') {
    return null;
  }

  const stack: string[] = [opening === '[' ? ']' : '}'];
  let inString = false;
  let quoteChar = '';
  let escaped = false;

  for (let i = index + 1; i < source.length; i += 1) {
    const ch = source[i] ?? '';

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quoteChar) {
        inString = false;
        quoteChar = '';
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      quoteChar = ch;
      continue;
    }

    if (ch === '[') {
      stack.push(']');
      continue;
    }
    if (ch === '{') {
      stack.push('}');
      continue;
    }
    if (ch === ']' || ch === '}') {
      const expected = stack[stack.length - 1];
      if (ch !== expected) {
        return null;
      }
      stack.pop();
      if (stack.length === 0) {
        return source.slice(index, i + 1);
      }
    }
  }

  return null;
}
