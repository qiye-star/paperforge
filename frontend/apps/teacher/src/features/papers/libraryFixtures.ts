/**
 * 试卷库（docs/rebuild/12 Task 14）测试共用的契约夹具：字段齐全，类型直接来自生成的 OpenAPI。
 * 只给 `*.test.ts[x]` 用（同 `paperFixtures.ts`）。
 */
import type { components } from "@jianti/api-client";

import { makeBankQuestion, makeSettings } from "./paperFixtures";

type Schemas = components["schemas"];
export type PaperSummary = Schemas["PaperSummaryOut"];
export type PaperFolder = Schemas["PaperFolderOut"];
export type PaperLibrary = Schemas["PaperLibraryOut"];
export type Paper = Schemas["PaperOut"];

export function makeSummary(over: Partial<PaperSummary> = {}): PaperSummary {
  return {
    id: "p-1",
    folderId: null,
    title: "初中数学练习卷",
    subtitle: "建议用时 90 分钟",
    subject: "数学",
    stage: "middle",
    presetKey: "classroom_quiz",
    columns: 1,
    questionCount: 2,
    totalScore: 10,
    assignmentCount: 0,
    createdAt: "2026-09-20T08:00:00Z",
    updatedAt: "2026-09-20T08:00:00Z",
    ...over,
  };
}

export function makeFolder(over: Partial<PaperFolder> = {}): PaperFolder {
  return { id: "f-1", parentId: null, name: "九年级上", paperCount: 0, ...over };
}

export function makeLibrary(over: Partial<PaperLibrary> = {}): PaperLibrary {
  return { folders: [], papers: [], ...over };
}

/** 两道题、一个板块（课堂测试的 `objective`）。 */
export function makePaper(over: Partial<Paper> = {}): Paper {
  return {
    id: "p-1",
    folderId: null,
    title: "初中数学练习卷",
    subtitle: "建议用时 90 分钟",
    settings: makeSettings(),
    items: [
      { questionId: "q-1", sectionId: "objective", score: 5, inBank: true, question: makeBankQuestion({ id: "q-1", stem: "第一题" }) },
      { questionId: "q-2", sectionId: "objective", score: 5, inBank: true, question: makeBankQuestion({ id: "q-2", stem: "第二题" }) },
    ],
    totalScore: 10,
    createdAt: "2026-09-20T08:00:00Z",
    updatedAt: "2026-09-20T08:00:00Z",
    ...over,
  };
}
