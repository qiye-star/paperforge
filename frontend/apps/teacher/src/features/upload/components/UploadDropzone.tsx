/**
 * 拖拽 + 文件选择区（docs/plan/10 §2.2）。用 `<label>` 包一个隐藏的 file input：点击任意位置
 * 打开系统选择器、键盘可达、`onDrop` 处理拖拽，三件事共用同一个入口，不需要手工模拟。
 *
 * 只收 PDF——非 PDF 会一路走到流水线里当"损坏 PDF"失败，不如在这里过滤掉。过滤掉的数量会
 * 显示出来，避免"拖了 5 个只有 3 个进了队列"的静默吞文件。
 *
 * 09c §6.4：放进导入面板左栏；「↑」换成圈题标志，「原卷与页面图先落盘」那一行挪到导入面板底栏。
 * 整页拖放由页面的 `DropOverlay` 接，这里的拖放只是拖到框里的那一种。
 */
import { LoopMark } from "@jianti/ui";
import { useState, type ChangeEvent, type DragEvent } from "react";

interface UploadDropzoneProps {
  onFiles: (files: File[]) => void;
  disabled?: boolean;
}

function isPdf(file: File): boolean {
  return file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
}

export function UploadDropzone({ onFiles, disabled = false }: UploadDropzoneProps) {
  const [rejected, setRejected] = useState(0);
  const [dragging, setDragging] = useState(false);

  function accept(incoming: FileList | null): void {
    const all = Array.from(incoming ?? []);
    const pdfs = all.filter(isPdf);
    setRejected(all.length - pdfs.length);
    if (pdfs.length > 0) onFiles(pdfs);
  }

  function handleDrop(event: DragEvent<HTMLLabelElement>): void {
    event.preventDefault();
    setDragging(false);
    if (disabled) return;
    accept(event.dataTransfer?.files ?? null);
  }

  function handleChange(event: ChangeEvent<HTMLInputElement>): void {
    accept(event.target.files);
    // 同一个文件选第二次也要触发 change——清掉 input 的当前值。
    event.target.value = "";
  }

  return (
    <div className="upload-dropzone-wrap">
      <label
        className={`drop-zone${disabled ? " working" : ""}${dragging ? " dragging" : ""}`}
        onDragOver={(event) => {
          event.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
      >
        <LoopMark size={44} bars className="upload-symbol" />
        <strong>拖入 PDF，或点击选择文件</strong>
        <p>支持批量选择，最多 100 份；同一份文件重复上传会被自动去重。</p>
        <input
          type="file"
          accept="application/pdf,.pdf"
          multiple
          hidden
          disabled={disabled}
          onChange={handleChange}
        />
      </label>
      {rejected > 0 ? (
        <p className="upload-dropzone-rejected">已忽略 {rejected} 个非 PDF 文件。</p>
      ) : null}
    </div>
  );
}
