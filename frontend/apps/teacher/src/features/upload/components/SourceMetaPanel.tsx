/**
 * 卷面元数据面板——学科 / 年级 / 年份，随每个文件的 `POST /documents` 一起提交
 * （`DocumentMetadataInput`，docs/plan/10 §2.2）。
 *
 * 学科读 `useEducationScope()`（@jianti/ui，纯 localStorage 的教学范围偏好）：改了这里也
 * 顺手写回范围，因为这两个值在教师的心智里是同一件事。年级候选来自 `gradesByStage[stage]`
 * ——学段变了候选跟着变，而不是让教师手敲一个和学段对不上的年级。
 */
import { useEducationScope } from "@jianti/ui";
import { gradesByStage, stageLabel, subjects } from "@jianti/domain";

import type { DocumentMetadataInput } from "../lib/runFilePipeline";

interface SourceMetaPanelProps {
  metadata: DocumentMetadataInput;
  onChange: (patch: Partial<DocumentMetadataInput>) => void;
  disabled?: boolean;
}

export function SourceMetaPanel({ metadata, onChange, disabled = false }: SourceMetaPanelProps) {
  const scope = useEducationScope();
  const gradeOptions = gradesByStage[scope.stage] ?? [];

  return (
    <section className="upload-card card" aria-label="卷面信息">
      <div className="section-title upload-title">
        <h2>卷面信息</h2>
        <p>随试卷一起提交，可在题库里检索</p>
      </div>
      <p className="upload-scope-note">
        <b>{scope.subject}</b>
        <span>当前教学范围 · {stageLabel(scope.stage)}</span>
      </p>
      <div className="upload-source-grid">
        <label>
          <span>学科</span>
          <select
            value={metadata.subject ?? scope.subject}
            disabled={disabled}
            onChange={(event) => {
              scope.setSubject(event.target.value);
              onChange({ subject: event.target.value });
            }}
          >
            {subjects.map((subject) => (
              <option key={subject} value={subject}>
                {subject}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>年级</span>
          <select
            value={metadata.grade ?? ""}
            disabled={disabled}
            onChange={(event) => onChange({ grade: event.target.value || null })}
          >
            <option value="">未指定</option>
            {gradeOptions.map((grade) => (
              <option key={grade} value={grade}>
                {grade}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>年份</span>
          <input
            type="number"
            inputMode="numeric"
            placeholder="如 2024"
            value={metadata.sourceYear ?? ""}
            disabled={disabled}
            onChange={(event) => {
              const raw = event.target.value.trim();
              onChange({ sourceYear: raw === "" ? null : Number(raw) });
            }}
          />
        </label>
      </div>
    </section>
  );
}
