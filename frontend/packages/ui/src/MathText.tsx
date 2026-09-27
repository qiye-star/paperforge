import katex from "katex";
import "katex/dist/katex.min.css";
import { useMemo } from "react";

interface MathTextSegment {
  key: string;
  html: string | null;
  text: string | null;
}

function renderSegments(text: string): MathTextSegment[] {
  const parts = text.split(/(\$[^$]+\$)/g);
  return parts.map((part, index) => {
    if (part.startsWith("$") && part.endsWith("$")) {
      const latex = part.slice(1, -1);
      try {
        return {
          key: `${latex}-${index}`,
          html: katex.renderToString(latex, { throwOnError: false, output: "html" }),
          text: null,
        };
      } catch {
        return { key: String(index), html: null, text: part };
      }
    }
    const normalizedText = part
      .replace(/\\r\\n(?=\s|[（(【[]|$)/g, "\n")
      .replace(/\\n(?=\s|[（(【[]|$)/g, "\n");
    return { key: String(index), html: null, text: normalizedText };
  });
}

/**
 * 行内 KaTeX 渲染，`$...$` 界定公式片段。
 *
 * `useMemo` 键在 `text` 上——旧版（`components/MathText.tsx`）没有任何缓存，绑定在可编辑字段上
 * 时每次按键都会重新调用 `katex.renderToString`，哪怕内容其实没变（父组件传来的是同一个字符串）。
 */
export function MathText({ text, className = "" }: { text: string; className?: string }) {
  const segments = useMemo(() => renderSegments(text), [text]);
  return (
    <span className={`math-text ${className}`.trim()}>
      {segments.map((segment) =>
        segment.html !== null ? (
          <span key={segment.key} className="math-inline" dangerouslySetInnerHTML={{ __html: segment.html }} />
        ) : (
          <span key={segment.key}>{segment.text}</span>
        ),
      )}
    </span>
  );
}
