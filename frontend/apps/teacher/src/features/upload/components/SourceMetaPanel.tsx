/**
 * 卷面元数据面板——学科 / 年级 / 年份，随每个文件的 `POST /documents` 一起提交
 * （`DocumentMetadataInput`，docs/plan/10 §2.2）。
 *
 * 学科读 `useEducationScope()`（@jianti/ui，纯 localStorage 的教学范围偏好）：改了这里也
 * 顺手写回范围，因为这两个值在教师的心智里是同一件事。年级候选来自 `gradesByStage[stage]`
 * ——学段变了候选跟着变，而不是让教师手敲一个和学段对不上的年级。
 */
import { Select, useEducationScope } from "@jianti/ui";
import { gradesByStage, subjects } from "@jianti/domain";

import type { DocumentMetadataInput } from "../lib/runFilePipeline";

interface SourceMetaPanelProps {
  metadata: DocumentMetadataInput;
  onChange: (patch: Partial<DocumentMetadataInput>) => void;
  disabled?: boolean;
}

/**
 * 09c §6.4：放进导入面板右栏——`h4` 标题 + 说明、三列（学科、年级两个 `Select`，年份输入框）。
 * 原来的「当前教学范围」提示条删掉（样张没有；教学范围已在顶栏）。
 */
export function SourceMetaPanel({ metadata, onChange, disabled = false }: SourceMetaPanelProps) {
  const scope = useEducationScope();
  const gradeOptions = gradesByStage[scope.stage] ?? [];

  return (
    <section className="upload-source" aria-label="卷面信息">
      <h4>
        卷面信息 <span>随试卷一起提交，可在题库里检索</span>
      </h4>
      <div className="grid3 upload-source-grid">
        <label className="field">
          <span>学科</span>
          <Select
            variant="field"
            value={metadata.subject ?? scope.subject}
            disabled={disabled}
            options={subjects.map((subject) => ({ value: subject, label: subject }))}
            onChange={(subject) => {
              scope.setSubject(subject);
              onChange({ subject });
            }}
          />
        </label>
        <label className="field">
          <span>年级</span>
          <Select
            variant="field"
            value={metadata.grade ?? ""}
            disabled={disabled}
            options={[{ value: "", label: "未指定" }, ...gradeOptions.map((grade) => ({ value: grade, label: grade }))]}
            onChange={(grade) => onChange({ grade: grade || null })}
          />
        </label>
        <label className="field">
          <span>年份</span>
          <input
            className="input"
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
