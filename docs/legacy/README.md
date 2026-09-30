# docs/legacy

旧系统「拣题 · 教师题库助手」的归档文档。旧系统是 Next.js 16 全栈单体（SQLite + Drizzle，本地单机、无认证），
已被 `backend/` + `frontend/` 的多角色在线平台取代，代码从主分支删除。

## 这里有什么

| 文件 | 内容 |
|---|---|
| `README-nextjs.md` | 旧系统的 README（其中的相对链接与图片已不指向当前文件） |
| `features.md` | 旧系统完整功能清单，可作为需求参考 |
| `code-review-2026-09-08.md` | 迁移前对旧代码的审查记录 |
| `images/` | 旧 README 用到的截图 |

## 旧代码在哪里

完整的旧代码保留在 git tag **`legacy-nextjs-final`**。新文档与代码注释里引用的「旧 `lib/…`」「旧 `app/…`」
「旧 `tests/*.test.mjs`」均指该 tag 里的路径。

## 如何恢复 / 查阅

```bash
# 在仓库外检出一份完整的旧工作树（推荐，不影响当前工作区）
git worktree add ../legacy legacy-nextjs-final
cd ../legacy && npm install && npm run dev      # 旧系统监听 :3050，Node 22.13–22.x

# 只想看某个文件
git show legacy-nextjs-final:lib/extraction-retry.ts

# 用完清理
git worktree remove ../legacy
```

旧系统没有登录，直接信任 `oai-authenticated-user-id` 请求头，**不要暴露到公网**。新系统不依赖它，
也不要为配合新架构去修改它。
