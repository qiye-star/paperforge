/**
 * 导入查重说明文字的纯函数（docs/rebuild/10f §2.3 的表）。
 *
 * 时间断言**与运行机器的时区无关**：输入串由本地时间 `new Date(2026, 8, 27, 11, 57)` 反推出 UTC 的
 * ISO 串，格式化回来应当还是本地的「9月27日 11:57」——无论测试跑在哪个时区。
 */
import { describe, expect, it } from "vitest";

import {
  duplicateContentDetail,
  duplicateContentFromError,
  duplicateNameDetail,
  duplicateNameFromError,
  existingStatusWord,
  formatUploadTime,
  parseServerTime,
  type DuplicateContentInfo,
  type DuplicateNameInfo,
} from "./duplicateDocument";

/** 本地 2026-09-27 11:57 对应的 UTC ISO 串（带 `Z`）。 */
const LOCAL_1157 = new Date(2026, 8, 27, 11, 57, 30).toISOString();
/** 本地 2026-09-26 17:45。 */
const LOCAL_1745 = new Date(2026, 8, 26, 17, 45).toISOString();
/** 本地 2026-09-27 10:49。 */
const LOCAL_1049 = new Date(2026, 8, 27, 10, 49).toISOString();

function nameInfo(over: Partial<DuplicateNameInfo["existing"]> & { sameNameCount?: number | null } = {}): DuplicateNameInfo {
  const { sameNameCount = 3, ...existing } = over;
  return {
    kind: "name",
    existing: {
      documentId: "doc-old",
      name: "2021答案.pdf",
      status: "complete",
      createdAt: LOCAL_1157,
      ...existing,
    },
    sameNameCount,
  };
}

function contentInfo(over: Partial<DuplicateContentInfo["existing"]> = {}): DuplicateContentInfo {
  return {
    kind: "content",
    existing: {
      documentId: "doc-old",
      name: "2021答案.pdf",
      status: "complete",
      createdAt: LOCAL_1049,
      ...over,
    },
    matchedPages: 20,
    comparedPages: 20,
  };
}

describe("formatUploadTime：「M月D日 HH:mm」本机时区", () => {
  it("带 Z 的 UTC 串", () => {
    expect(formatUploadTime(LOCAL_1157)).toBe("9月27日 11:57");
  });

  it("没有时区后缀的按 UTC 解释（服务端 naive datetime 的 isoformat）", () => {
    expect(formatUploadTime(LOCAL_1157.replace(/Z$/, ""))).toBe("9月27日 11:57");
  });

  it("+00:00 后缀、微秒小数、空格分隔都能解析", () => {
    const base = LOCAL_1157.replace(/\.\d{3}Z$/, "");
    expect(formatUploadTime(`${base}.123456+00:00`)).toBe("9月27日 11:57");
    expect(formatUploadTime(`${base.replace("T", " ")}.123456`)).toBe("9月27日 11:57");
  });

  it("小时与分钟补零，月日不补", () => {
    const iso = new Date(2026, 0, 5, 7, 3).toISOString();
    expect(formatUploadTime(iso)).toBe("1月5日 07:03");
  });

  it("解析不了 / 空值返回 null", () => {
    expect(formatUploadTime("不是时间")).toBeNull();
    expect(formatUploadTime("")).toBeNull();
    expect(formatUploadTime(null)).toBeNull();
    expect(parseServerTime("   ")).toBeNull();
  });
});

describe("existingStatusWord", () => {
  it("complete→已入库，reviewing→待审核，extracting→识别中", () => {
    expect(existingStatusWord("complete")).toBe("已入库");
    expect(existingStatusWord("reviewing")).toBe("待审核");
    expect(existingStatusWord("extracting")).toBe("识别中");
    expect(existingStatusWord(null)).toBeNull();
  });
});

describe("duplicateNameDetail", () => {
  it("规格样例：《2021答案.pdf》9月27日 11:57 上传，已入库；同名共 3 份", () => {
    expect(duplicateNameDetail(nameInfo())).toBe("《2021答案.pdf》9月27日 11:57 上传，已入库；同名共 3 份");
  });

  it("已有那份是 uploading：同名文档上次没有传完（9月26日 17:45）", () => {
    expect(duplicateNameDetail(nameInfo({ status: "uploading", createdAt: LOCAL_1745 }))).toBe(
      "同名文档上次没有传完（9月26日 17:45）",
    );
  });

  it("状态词随已有文档状态变", () => {
    expect(duplicateNameDetail(nameInfo({ status: "reviewing" }))).toContain("上传，待审核；");
    expect(duplicateNameDetail(nameInfo({ status: "extracting" }))).toContain("上传，识别中；");
  });

  it("extra 缺项时跳过那一段，不拼出 undefined / null", () => {
    const text = duplicateNameDetail(
      nameInfo({ name: null, status: null, createdAt: null, sameNameCount: null }),
    );
    expect(text).toBe("同名文档此前已上传");
  });
});

describe("duplicateContentDetail", () => {
  it("规格样例：与《2021答案.pdf》（9月27日 10:49 上传，已入库）相同：20/20 页一致", () => {
    expect(duplicateContentDetail(contentInfo())).toBe(
      "与《2021答案.pdf》（9月27日 10:49 上传，已入库）相同：20/20 页一致",
    );
  });

  it("缺时间时括号里只剩状态词", () => {
    expect(duplicateContentDetail(contentInfo({ createdAt: null, status: "reviewing" }))).toBe(
      "与《2021答案.pdf》（待审核）相同：20/20 页一致",
    );
  });
});

describe("从异常里取（只认 code）", () => {
  it("duplicate_document_name 的 camelCase extra", () => {
    const error = Object.assign(new Error("该文档已上传"), {
      code: "duplicate_document_name",
      extra: {
        existingDocumentId: "doc-old",
        existingName: "2021答案.pdf",
        existingStatus: "complete",
        existingCreatedAt: "2026-09-27T03:57:00+00:00",
        sameNameCount: 3,
      },
    });
    expect(duplicateNameFromError(error)).toEqual({
      kind: "name",
      existing: {
        documentId: "doc-old",
        name: "2021答案.pdf",
        status: "complete",
        createdAt: "2026-09-27T03:57:00+00:00",
      },
      sameNameCount: 3,
    });
    // 同一个异常不会被当成同内容。
    expect(duplicateContentFromError(error)).toBeNull();
  });

  it("duplicate_document_content 带页数", () => {
    const error = {
      code: "duplicate_document_content",
      extra: { existingDocumentId: "doc-old", existingStatus: "reviewing", matchedPages: 19, comparedPages: 20 },
    };
    expect(duplicateContentFromError(error)).toEqual({
      kind: "content",
      existing: { documentId: "doc-old", name: null, status: "reviewing", createdAt: null },
      matchedPages: 19,
      comparedPages: 20,
    });
  });

  it("未知状态值当 null；别的 code、非对象一律 null", () => {
    const info = duplicateNameFromError({ code: "duplicate_document_name", extra: { existingStatus: "weird" } });
    expect(info?.existing.status).toBeNull();
    expect(duplicateNameFromError({ code: "page_content_locked" })).toBeNull();
    expect(duplicateNameFromError(new Error("Failed to fetch"))).toBeNull();
    expect(duplicateContentFromError("duplicate_document_content")).toBeNull();
  });
});
