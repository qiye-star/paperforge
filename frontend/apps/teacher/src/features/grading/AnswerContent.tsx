/**
 * 一份作答的内容：选择题的选项、文字（`MathText` 渲染 `$…$` 公式）、照片（缩略图，点开放大）。
 * 学生作答是不可信输入：只当文本渲染（MathText 走 KaTeX 的 `throwOnError: false`，不注入 HTML）。
 */
import { Dialog, MathText } from "@jianti/ui";
import type { QuestionAnswers } from "@jianti/api-client";
import { useState } from "react";

import { formatChoiceKeys } from "./gradingModel";

type Answer = QuestionAnswers["answers"][number]["answer"];

export function AnswerContent({ answer, studentName }: { answer: Answer; studentName: string }) {
  const [zoomed, setZoomed] = useState<string | null>(null);
  const choices = formatChoiceKeys(answer.choiceKeys);
  const text = answer.text?.trim() ?? "";
  const empty = !choices && !text && answer.images.length === 0;

  return (
    <div className="grading-answer-content">
      {empty ? <p className="grading-answer-empty">未作答</p> : null}
      {choices ? (
        <p className="grading-answer-choices">
          <span className="muted">选择</span> {choices}
        </p>
      ) : null}
      {text ? <MathText className="grading-answer-text" text={text} /> : null}
      {answer.images.length > 0 ? (
        <div className="grading-answer-images">
          {answer.images.map((image, index) => (
            <button
              key={image.key}
              type="button"
              className="grading-answer-thumb"
              aria-label={`放大第 ${index + 1} 张作答照片`}
              onClick={() => setZoomed(image.url)}
            >
              <img src={image.url} alt={`${studentName}的作答照片 ${index + 1}`} loading="lazy" />
            </button>
          ))}
        </div>
      ) : null}
      <Dialog open={zoomed !== null} onClose={() => setZoomed(null)} title={`${studentName}的作答照片`} size="lg" className="grading-zoom">
        {zoomed ? <img className="grading-zoom-image" src={zoomed} alt={`${studentName}的作答照片（放大）`} /> : null}
      </Dialog>
    </div>
  );
}
