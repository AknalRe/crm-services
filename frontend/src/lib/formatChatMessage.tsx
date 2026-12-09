import React from 'react';
import { sanitizeSafeUrl } from './url';

export interface FormatChatMessageOptions {
  renderMention?: (token: string, keyPrefix: string) => React.ReactNode | null;
}

function trimUrlTrailingPunctuation(raw: string): { clean: string; trailing: string } {
  let clean = raw;
  while (clean.length > 0) {
    const last = clean[clean.length - 1];
    if (/[.,;!?*_~]/.test(last)) {
      clean = clean.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const openCount = (clean.match(/\(/g) || []).length;
      const closeCount = (clean.match(/\)/g) || []).length;
      if (closeCount > openCount) {
        clean = clean.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { clean, trailing: raw.slice(clean.length) };
}

/**
 * Safely formats chat messages containing Markdown and WhatsApp syntax
 * (`**bold**`, `*bold*`, `_italic_`, `~~strike~~`, `~strike~`, `` `code` ``,
 * fenced code blocks, blockquotes, headings, and clickable URLs/emails)
 * using React elements only (zero dangerouslySetInnerHTML).
 */
export function formatChatMessage(
  text: string,
  options: FormatChatMessageOptions = {}
): React.ReactNode {
  if (!text) return null;

  const protectedNodes: React.ReactNode[] = [];
  let keyCounter = 0;

  const pushProtected = (node: React.ReactNode) => {
    const idx = protectedNodes.length;
    protectedNodes.push(node);
    return `\uE000${idx}\uE001`;
  };

  // 1. Extract fenced code blocks (```lang?\n...\n``` or ```...```) first so contents stay verbatim
  const withBlocksReplaced = text.replace(
    /```(?:([a-zA-Z0-9_-]+)[ \t]*\n([\s\S]*?)```|([\s\S]*?)```)/g,
    (_m, _lang, multiLineBody, inlineBody) => {
      const rawBody = multiLineBody !== undefined ? multiLineBody : inlineBody;
      const trimmed = String(rawBody || '').replace(/^\n+|\n+$/g, '');
      return pushProtected(
        <pre
          key={`cb-${keyCounter++}`}
          className="my-1.5 px-3 py-2 rounded-md bg-slate-100 text-slate-900 border border-slate-200 font-mono text-[12px] overflow-x-auto whitespace-pre leading-relaxed"
        >
          <code>{trimmed}</code>
        </pre>
      );
    }
  );

  // 2. Extract inline monospace (`...`)
  const withInlineCodeReplaced = withBlocksReplaced.replace(/`([^`\n]+)`/g, (_m, codeSpan) =>
    pushProtected(
      <code
        key={`ic-${keyCounter++}`}
        className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 font-mono text-[12px] text-rose-700 break-words"
      >
        {codeSpan}
      </code>
    )
  );

  // 3. Extract URLs, emails, and optional @mentions before inline bold/italic/strike
  const tokenized = withInlineCodeReplaced.replace(
    /(https?:\/\/[^\s<>\uE000\uE001]+|\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b|(?<![a-zA-Z0-9._%+-])@(?:\+?\d{6,20}|[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9])?))/gi,
    (part) => {
      if (/^https?:\/\//i.test(part)) {
        const { clean, trailing } = trimUrlTrailingPunctuation(part);
        const safeUrl = sanitizeSafeUrl(clean, { allowRelative: false });
        if (!safeUrl) {
          return part;
        }
        return (
          pushProtected(
            <a
              key={`url-${keyCounter++}`}
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="underline text-indigo-700 hover:text-indigo-900 break-all font-medium"
            >
              {clean}
            </a>
          ) + trailing
        );
      }

      if (!part.startsWith('@') && part.includes('@')) {
        const safeMailto = sanitizeSafeUrl(`mailto:${part}`, {
          allowRelative: false,
          allowMailto: true,
        });
        if (!safeMailto) {
          return part;
        }
        return pushProtected(
          <a
            key={`mail-${keyCounter++}`}
            href={safeMailto}
            className="underline text-indigo-700 hover:text-indigo-900 break-all font-medium"
          >
            {part}
          </a>
        );
      }

      if (part.startsWith('@') && options.renderMention) {
        const customNode = options.renderMention(part, `m-${keyCounter++}`);
        if (customNode) {
          return pushProtected(customNode);
        }
      }

      return part;
    }
  );

  const expandPlaceholders = (segment: string): React.ReactNode => {
    const segParts = segment.split(/(\uE000\d+\uE001)/g);
    return segParts.map((sp, i) => {
      const m = /^\uE000(\d+)\uE001$/.exec(sp);
      if (m) {
        return <React.Fragment key={`p-${i}-${m[1]}`}>{protectedNodes[Number(m[1])]}</React.Fragment>;
      }
      return sp ? <React.Fragment key={`t-${i}`}>{sp}</React.Fragment> : null;
    });
  };

  const formatInline = (segment: string, depth = 0): React.ReactNode => {
    if (!segment || depth > 4) return expandPlaceholders(segment);

    const patterns: Array<{
      type: 'bold' | 'italic' | 'strike';
      regex: RegExp;
    }> = [
      // Markdown **bold** MUST precede WhatsApp *bold*
      {
        type: 'bold',
        regex: /(^|[\s([>~_])\*\*([^\n*](?:[^\n]*?[^\n*])?)\*\*(?=$|[\s.,!?;:)\]<~_])/,
      },
      {
        type: 'bold',
        regex: /(^|[\s([>~_])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?=$|[\s.,!?;:)\]<~_])/,
      },
      {
        type: 'italic',
        regex: /(^|[\s([>*~])_([^\s_](?:[^_\n]*[^\s_])?)_(?=$|[\s.,!?;:)\]<*~])/,
      },
      {
        type: 'strike',
        regex: /(^|[\s([>*_])~~([^\s~](?:[^~\n]*[^\s~])?)~~(?=$|[\s.,!?;:)\]<*_])/,
      },
      {
        type: 'strike',
        regex: /(^|[\s([>*_])~([^\s~](?:[^~\n]*[^\s~])?)~(?=$|[\s.,!?;:)\]<*_])/,
      },
    ];

    let bestMatch: {
      type: 'bold' | 'italic' | 'strike';
      index: number;
      prefix: string;
      inner: string;
      fullLength: number;
    } | null = null;

    for (const p of patterns) {
      const m = p.regex.exec(segment);
      if (m && m[2]) {
        const idx = m.index;
        if (!bestMatch || idx < bestMatch.index) {
          bestMatch = {
            type: p.type,
            index: idx,
            prefix: m[1],
            inner: m[2],
            fullLength: m[0].length,
          };
        }
      }
    }

    if (!bestMatch) return expandPlaceholders(segment);

    const before = segment.slice(0, bestMatch.index) + bestMatch.prefix;
    const after = segment.slice(bestMatch.index + bestMatch.fullLength);
    const innerNode = formatInline(bestMatch.inner, depth + 1);

    const wrapped =
      bestMatch.type === 'bold' ? (
        <strong key={`fmt-${keyCounter++}`} className="font-semibold">
          {innerNode}
        </strong>
      ) : bestMatch.type === 'italic' ? (
        <em key={`fmt-${keyCounter++}`} className="italic">
          {innerNode}
        </em>
      ) : (
        <del key={`fmt-${keyCounter++}`} className="line-through text-gray-500">
          {innerNode}
        </del>
      );

    return (
      <>
        {before ? expandPlaceholders(before) : null}
        {wrapped}
        {after ? formatInline(after, depth) : null}
      </>
    );
  };

  // 4. Line-level support for headings (# / ## / ###) and blockquotes (> ...) outside fenced code blocks
  const lines = tokenized.split('\n');
  const renderedLines: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blockquote grouping (> ...)
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      renderedLines.push(
        <blockquote
          key={`bq-${keyCounter++}`}
          className="my-1 pl-2.5 py-0.5 border-l-2 border-indigo-400 bg-slate-50/90 text-gray-700 rounded-r"
        >
          {quoteLines.map((ql, qIdx) => (
            <React.Fragment key={`ql-${qIdx}`}>
              {qIdx > 0 && '\n'}
              {formatInline(ql)}
            </React.Fragment>
          ))}
        </blockquote>
      );
      continue;
    }

    // Markdown headings (#, ##, ###)
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const cls =
        level === 1
          ? 'font-bold text-sm text-gray-900 mt-1'
          : level === 2
            ? 'font-semibold text-[13px] text-gray-900 mt-1'
            : 'font-semibold text-xs text-gray-800 mt-0.5';
      renderedLines.push(
        <div key={`hd-${keyCounter++}`} className={cls}>
          {formatInline(headingMatch[2])}
        </div>
      );
      i++;
      continue;
    }

    // Standalone protected block node (like fenced code block <pre>) without extra newline padding
    const standaloneBlock = /^\s*(\uE000\d+\uE001)\s*$/.exec(line);
    if (standaloneBlock) {
      renderedLines.push(
        <React.Fragment key={`ln-${keyCounter++}`}>
          {expandPlaceholders(standaloneBlock[1])}
        </React.Fragment>
      );
      i++;
      continue;
    }

    const needBreak =
      renderedLines.length > 0 &&
      !(i > 0 && (/^>\s?/.test(lines[i - 1]) || /^(#{1,3})\s+/.test(lines[i - 1]) || /^\s*\uE000\d+\uE001\s*$/.test(lines[i - 1])));

    renderedLines.push(
      <React.Fragment key={`ln-${keyCounter++}`}>
        {needBreak && '\n'}
        {formatInline(line)}
      </React.Fragment>
    );
    i++;
  }

  return renderedLines;
}
