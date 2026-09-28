/**
 * 每题的拍照区（docs/rebuild/13 Task 17「Phase B 开工须知」）：
 *   选图 / 拍照 → 类型检查 → `compressImage`（长边 2000、JPEG 0.85、透明底铺白；解码失败提示「这张图片打不开」）
 *   → **压缩之后**查 10 MB（大原图压缩后通常远小于 10 MB，压缩前拦会误伤手机原图）→ `uploadAnswerImage`
 *   （票据 → 直传 → 确认）→ 缩略图 / 删除；
 *   失败只按 `error.code` 给提示：`payload_too_large` / `image_*` / `answer_image_limit` 等服务端校验错误不给重试
 *   （确认步校验失败时服务端已经删掉对象，重试同一个 key 没有意义）；断网、5xx 等可重试的失败显示「重试」——
 *   `extra.step === "confirm"` 且 `extra.uploaded === true` 时对象已经在存储里，只重做确认（`confirmAnswerImage`），
 *   不重新走票据 + 直传；确认时发现对象不在（`upload_not_completed`）则整张重传。
 * 满 3 张（`MAX_IMAGES_PER_ANSWER`）后按钮禁用并说明——名额按「已传上的 + 正在传的 + 失败的」算：失败的那张一直占位，
 * 直到重试成功（变成已传上的）或被移除；「满了」与「还能加 N 张」用同一个口径（M5）。失败张数经 `onFailed` 报给页面，
 * 交卷前提示「第 N 题有 M 张照片没传上去」。显示压缩前后的体积（只对本次会话里传的图有数）。
 *
 * 上传是 `fetch` 直传，拿不到字节级进度——进度只分「正在压缩 / 正在上传」两段，配一个循环的圈题。
 */
import {
  ApiError,
  confirmAnswerImage,
  removeAnswerImage,
  uploadAnswerImage,
  type AnswerResult,
} from "@jianti/api-client";
import { MAX_ANSWER_IMAGE_BYTES, MAX_IMAGES_PER_ANSWER } from "@jianti/domain";
import { LoopMark } from "@jianti/ui";
import { Camera, RotateCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ACCEPTED_IMAGE_TYPES, formatBytes, nextImageIndex, type AnswerImage } from "./answerModel";
import { compressImage } from "./compressImage";
import { readonlyCodeOf, type ReadonlyCode } from "./useAnswerDraft";

export const TOO_LARGE_MESSAGE = "这张图压缩后仍超过 10 MB，换一张或拍小一点";
const UNDECODABLE_MESSAGE = "这张图片打不开，换一张试试";
const WRONG_TYPE_MESSAGE = "只能上传 JPG、PNG 或 WebP 格式的图片";

interface Compressed {
  blob: Blob;
  width: number;
  height: number;
  contentType: string;
}

interface PendingUpload {
  localId: string;
  index: number;
  originalSize: number;
  compressed: Compressed | null;
  previewUrl: string | null;
  stage: "compressing" | "uploading" | "failed";
  message: string | null;
  /** 失败时：对象已经传上去、只差确认（R35 `extra.uploaded`），重试只调确认。 */
  confirmKey: string | null;
  retryable: boolean;
}

interface UploadFailure {
  message: string;
  retryable: boolean;
  /** 可重试且对象已经在存储里（确认步失败）时的 key：重试只重做确认。 */
  confirmKey: string | null;
}

/** 只按 `error.code` 分支（frontend/CLAUDE.md 硬规则）。 */
function uploadFailure(error: unknown): UploadFailure {
  const fail = (message: string): UploadFailure => ({ message, retryable: false, confirmKey: null });
  if (!(error instanceof ApiError)) return { message: "图片没有传上去", retryable: true, confirmKey: null };
  switch (error.code) {
    case "payload_too_large":
      return fail(TOO_LARGE_MESSAGE);
    case "answer_image_limit":
      return fail(`每道题最多 ${MAX_IMAGES_PER_ANSWER} 张，这张没有加上`);
    case "image_undecodable":
    case "image_format_mismatch":
    case "image_too_large":
    case "image_dimension_mismatch":
    case "image_alpha_requires_png":
      return fail("这张图片没通过检查，换一张或重新拍一张");
    case "upload_not_completed":
      // 确认时对象不在存储里：整张重传（不带 confirmKey）。
      return { message: "图片没有传上去", retryable: true, confirmKey: null };
    default:
      break;
  }
  const retryable = error.code === "upload_failed" || error.retryable || error.status >= 500;
  if (!retryable) return fail("图片没有传上去");
  const { step, uploaded, key } = error.extra;
  const confirmKey = step === "confirm" && uploaded === true && typeof key === "string" ? key : null;
  return { message: error.code === "upload_failed" ? "网络断了，图片没有传上去" : "图片没有传上去", retryable: true, confirmKey };
}

function makePreview(blob: Blob): string | null {
  try {
    return typeof URL.createObjectURL === "function" ? URL.createObjectURL(blob) : null;
  } catch {
    return null;
  }
}

function revokePreview(url: string | null): void {
  if (!url) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // 忽略：预览地址释放失败不影响作答。
  }
}

let nextLocalId = 0;

export interface PhotoAreaProps {
  submissionId: string;
  questionId: string;
  images: readonly AnswerImage[];
  disabled: boolean;
  onImages: (questionId: string, images: AnswerResult["images"]) => void;
  onReadonly: (code: ReadonlyCode) => void;
  /** 有照片正在压缩 / 上传时为 true：交卷前要等它传完。 */
  onBusy?: (questionId: string, uploading: boolean) => void;
  /** 这道题上传失败、还没重试成功也没移除的照片张数（交卷前提示）。 */
  onFailed?: (questionId: string, count: number) => void;
}

export function PhotoArea({ submissionId, questionId, images, disabled, onImages, onReadonly, onBusy, onFailed }: PhotoAreaProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<PendingUpload[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  /** 本次会话里传成功的图：key → 压缩前后体积（服务端不回体积）。 */
  const [sizes, setSizes] = useState<Record<string, { before: number; after: number }>>({});
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  useEffect(() => () => pendingRef.current.forEach((item) => revokePreview(item.previewUrl)), []);

  const failed = pending.filter((item) => item.stage === "failed").length;
  const active = pending.length - failed;
  useEffect(() => {
    onBusy?.(questionId, active > 0);
  }, [onBusy, questionId, active]);
  useEffect(() => {
    onFailed?.(questionId, failed);
  }, [onFailed, questionId, failed]);
  // 同一个口径：已传上的 + 正在传的 + 失败的（失败的占位到重试成功或移除）。
  const used = images.length + pending.length;
  const full = used >= MAX_IMAGES_PER_ANSWER;
  const left = Math.max(0, MAX_IMAGES_PER_ANSWER - used);

  function patch(localId: string, next: Partial<PendingUpload>) {
    setPending((list) => list.map((item) => (item.localId === localId ? { ...item, ...next } : item)));
  }

  function drop(localId: string) {
    setPending((list) => {
      const hit = list.find((item) => item.localId === localId);
      revokePreview(hit?.previewUrl ?? null);
      return list.filter((item) => item.localId !== localId);
    });
  }

  async function finish(item: PendingUpload, run: () => Promise<AnswerResult>, key: string | null) {
    patch(item.localId, { stage: "uploading", message: null });
    try {
      const answer = await run();
      onImages(questionId, answer.images);
      const uploadedKey = key ?? answer.images.find((image) => !images.some((known) => known.key === image.key))?.key;
      if (uploadedKey && item.compressed) {
        setSizes((map) => ({ ...map, [uploadedKey]: { before: item.originalSize, after: item.compressed!.blob.size } }));
      }
      drop(item.localId);
    } catch (error) {
      const code = readonlyCodeOf(error);
      if (code) onReadonly(code);
      const { message, retryable, confirmKey } = uploadFailure(error);
      patch(item.localId, { stage: "failed", message, retryable: retryable && !code, confirmKey });
    }
  }

  function upload(item: PendingUpload) {
    const compressed = item.compressed;
    if (!compressed) return;
    if (item.confirmKey) {
      const key = item.confirmKey;
      void finish(item, () => confirmAnswerImage(submissionId, questionId, {
        key,
        contentType: compressed.contentType,
        width: compressed.width,
        height: compressed.height,
      }), key);
      return;
    }
    void finish(item, () => uploadAnswerImage({
      submissionId,
      questionId,
      index: item.index,
      blob: compressed.blob,
      contentType: compressed.contentType,
      width: compressed.width,
      height: compressed.height,
      fileName: `answer-${item.index}.jpg`,
    }), null);
  }

  async function accept(file: File) {
    setNotice(null);
    if (!(ACCEPTED_IMAGE_TYPES as readonly string[]).includes(file.type)) {
      setNotice(WRONG_TYPE_MESSAGE);
      return;
    }
    const index = nextImageIndex(images.map((image) => image.key), pendingRef.current.map((item) => item.index));
    nextLocalId += 1;
    const item: PendingUpload = {
      localId: `up-${nextLocalId}`,
      index,
      originalSize: file.size,
      compressed: null,
      previewUrl: null,
      stage: "compressing",
      message: null,
      confirmKey: null,
      retryable: true,
    };
    setPending((list) => [...list, item]);
    let compressed: Compressed;
    try {
      compressed = await compressImage(file);
    } catch {
      drop(item.localId);
      setNotice(UNDECODABLE_MESSAGE);
      return;
    }
    // 10 MB 只查压缩之后的体积（后端 / 票据的上限针对的就是要上传的这份字节）。
    if (compressed.blob.size > MAX_ANSWER_IMAGE_BYTES) {
      drop(item.localId);
      setNotice(TOO_LARGE_MESSAGE);
      return;
    }
    const ready: PendingUpload = { ...item, compressed, previewUrl: makePreview(compressed.blob), stage: "uploading" };
    patch(item.localId, ready);
    upload(ready);
  }

  async function remove(key: string) {
    setRemoving(key);
    setNotice(null);
    try {
      const answer = await removeAnswerImage(submissionId, questionId, key);
      onImages(questionId, answer.images);
    } catch (error) {
      const code = readonlyCodeOf(error);
      if (code) onReadonly(code);
      setNotice("没删掉，请再试一次");
    } finally {
      setRemoving(null);
    }
  }

  return (
    <div className="ans-photos-wrap" data-photo-area={questionId}>
      <div className="ans-photos">
        {images.map((image, order) => {
          const size = sizes[image.key];
          return (
            <figure key={image.key} className="ans-ph" data-photo="done">
              <img src={image.url} alt={`第 ${order + 1} 张作答照片`} />
              <figcaption className="ans-ph-cap">
                <b>照片 {order + 1}</b>
                {size ? <span className="num" data-photo-size>{formatBytes(size.before)} → {formatBytes(size.after)}</span> : null}
                {disabled ? null : (
                  <button
                    type="button"
                    className="ans-ph-del"
                    aria-label={`删除照片 ${order + 1}`}
                    disabled={removing === image.key}
                    onClick={() => void remove(image.key)}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                )}
              </figcaption>
            </figure>
          );
        })}
        {pending.map((item) => (
          <div key={item.localId} className={item.stage === "failed" ? "ans-ph up failed" : "ans-ph up"} data-photo={item.stage}>
            {item.previewUrl ? <img src={item.previewUrl} alt="" aria-hidden="true" /> : null}
            <div className="ans-ph-state">
              {item.stage === "failed" ? (
                <>
                  <span role="alert">{item.message}</span>
                  <span className="ans-ph-actions">
                    {item.retryable ? (
                      <button type="button" className="btn btn-sm" data-photo-retry onClick={() => upload(item)}>
                        <RotateCw size={14} aria-hidden="true" />重试
                      </button>
                    ) : null}
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => drop(item.localId)}>移除</button>
                  </span>
                </>
              ) : (
                <>
                  <LoopMark size={30} animated tone="current" />
                  <span>{item.stage === "compressing" ? "正在压缩" : "正在上传"}</span>
                  {item.compressed ? (
                    <span className="num ans-ph-size" data-photo-size>
                      {formatBytes(item.originalSize)} → {formatBytes(item.compressed.blob.size)}
                    </span>
                  ) : null}
                </>
              )}
            </div>
          </div>
        ))}
        {disabled ? null : (
          <button
            type="button"
            className="ans-ph add"
            data-photo-add
            disabled={full}
            onClick={() => inputRef.current?.click()}
          >
            <Camera size={20} aria-hidden="true" />
            拍照或选图片
            <small>{full ? `每题最多 ${MAX_IMAGES_PER_ANSWER} 张，已经满了` : `还能加 ${left} 张 · 单张不超过 10 MB`}</small>
          </button>
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        accept={ACCEPTED_IMAGE_TYPES.join(",")}
        capture="environment"
        data-photo-input
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void accept(file);
        }}
      />
      {notice ? <p className="ans-notice" role="alert" data-photo-notice>{notice}</p> : null}
    </div>
  );
}
