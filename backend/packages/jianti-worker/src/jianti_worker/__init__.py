"""jianti-worker：arq 后台任务进程，与 API 进程完全独立。

最重要的规则：worker 绝不能通过 HTTP 调用本系统自己的 API（这是旧系统 lib/extraction-queue.ts
的错误做法）。HTTP 路由与 arq 任务都只是 jianti_domains 服务函数的调用方，互不调用。
见 backend/packages/jianti-worker/CLAUDE.md 与 docs/rebuild/08。
"""
