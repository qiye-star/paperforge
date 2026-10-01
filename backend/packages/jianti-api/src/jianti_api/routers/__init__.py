"""按资源分组的路由。见 docs/rebuild/06 第六节的路由分组表；``/platform/*`` 全部挂 ``require_ops``。

``ALL_ROUTERS`` 是 ``jianti_api.main`` 装配 app 的唯一入口——新增一个 router 模块只需要在这里
加一行，不需要改 ``main.py``。

## 本阶段（06）之后，16 组路由分组的落地状态

已建（真实端点或契约占位，见各文件顶部的说明）：

- ``/healthz``（02，06 补齐 response_model/operation_id）
- ``/auth``、``/platform``（05）
- ``/questions``（06：``listQuestions``/``getQuestion`` 真实，其余占位）
- ``/documents``（06：``getDocument``/``confirmPageUpload`` 真实；08 补充
  ``queueDocumentExtraction``/``streamDocumentEvents``/``getDocumentProgress`` 真实；
  ``review``/``delete`` 仍占位）
- ``/bank``（06：占位）
- ``/paper-library``、``/papers``（06：占位）
- ``/tenant``（06：占位）
- ``/files``（06：``createUploadTicket``/``createDownloadUrl`` 真实——预签名票据签发，
  见 ``jianti_api.files_acl`` 与 ``jianti_adapters.storage``）

- ``/models``、``/usage``（07：模型网关与计量计费，真实端点——``/models`` 全部真实，
  ``/usage`` 全部真实；``/platform/model-profiles``、``/platform/tenants/{id}/quotas``
  也在这个阶段加进 ``platform.py``，两个跨租户账单聚合端点占位见 14）

- ``/queue``（08：识题队列总览与控制，真实端点——``getExtractionQueue``/
  ``streamQueueEvents``/``pauseExtractionQueue``/``resumeExtractionQueue``/
  ``setExtractionConcurrency``，见 ``queue.py``）

- ``/documents/{id}/answer-imports/*``（10 Task 5B：答案卷补充导入的三个端点——
  ``createAnswerImportBatch``/``getAnswerImport``/``bindAnswerImport``，见
  ``answer_imports.py``；与 ``documents.py`` 同一个 prefix，独立模块避免那个文件继续膨胀）

- ``/tags`` 与 ``/questions/{id}/tags``（10 Task 14B：题目标签——``listTags`` 读本租户
  词表；``setQuestionTags`` 按名 get-or-create 后整集替换该题标签，补上规格验收 28
  「标签只能从该学段学科的目录中选」此前缺失的写入入口，见 ``tags.py``）

- ``/paper-folders``（12 Task 3：卷库文件夹的创建/改名移动/删除，与题库文件夹同一套
  8 层 / 同级不重名规则，``scope_label="卷库"``，见 ``paper_folders.py``）
- ``/paper-templates``（12 Task 4：我的模板——``listPaperTemplates``/``createPaperTemplate``/
  ``replacePaperTemplate``/``deletePaperTemplate`` 全部真实，见 ``paper_templates.py``；
  四个内置预设不入库，只存教师自建 ``kind = custom`` 行，R22）

- ``/classes``（13 Task 3：教师班级管理——``listStudentAccounts``/``listClasses``/
  ``createClass``/``getClass``/``updateClass``/``addClassStudent``/``removeClassStudent``/
  ``linkStudentAccount`` 全部真实，见 ``classes.py``；``Action.CLASS_MANAGE`` 粗粒度门 +
  ``jianti_domains.teaching.access.can_manage_class`` 资源级判断，教师只见任教班级，
  学校管理员看全部）

**预留但本阶段不建文件**，对应功能阶段落地时再加对应模块并在这里注册：
``practice``（13 其余任务）。

- ``/assignments``（13 Task 4：布置作业——``previewAssignment``/``listAssignments``/``createAssignment``/
  ``getAssignment``/``closeAssignment``/``reopenAssignment``，见 ``assignments.py``；13 Task 7 追加
  ``getAssignmentReport``/``listAssignmentSubmissions``/``listQuestionAnswers``/``adoptQuestionAiScores``/
  ``publishAssignment``）
- ``/submissions``（13 Task 7：批改台按学生视图——``getSubmissionForReview``/``setSubmissionScore``/
  ``adoptAiScore``/``adoptAllAiScores``/``rejectAiScores``/``updateSubmissionComment``/
  ``retrySubmissionGrading``，见 ``submissions.py``）
- ``/student``（13 Task 5：学生作答与交卷——``listMyAssignments``/``startMySubmission``/``getMySubmission``/
  ``saveMyAnswers``/``confirmAnswerImage``/``removeAnswerImage``/``submitMySubmission``/``getMyResult``，见
  ``student.py``）
- ``/queue/grading``（13 Task 6c：批改队列——``getGradingQueue``/``resumeGradingQueue``，
见 ``grading_queue.py``）
- ``/student/mistakes*``、``/student/practice*``（13 Task 8：错题本与自主练习——``listMyMistakes``/
  ``removeMyMistake``/``markMistakeMastered``/``getPracticeOptions``/``listMyPractice``/
  ``createPracticeSession``/``getPracticeSession``/``submitPractice``，见 ``student_learning.py``；
  只出本校校本库有标准答案、已入库的单选 / 多选 / 填空题）
- ``/comment-templates``（13 追加需求「评语模板」：``listCommentTemplates``/``createCommentTemplate``/
  ``updateCommentTemplate``/``deleteCommentTemplate``，见 ``comment_templates.py``；
  只有教师能用，只能动自己的）
"""

from fastapi import APIRouter

from jianti_api.routers import (
    account_profile,
    answer_imports,
    assignments,
    auth,
    bank,
    classes,
    comment_templates,
    documents,
    files,
    grading_queue,
    health,
    models,
    paper_folders,
    paper_presets,
    paper_templates,
    papers,
    platform,
    platform_audit,
    platform_billing,
    platform_health,
    platform_models_extra,
    platform_paper_presets,
    platform_public_bank,
    platform_tag_catalog,
    platform_tenant_people,
    platform_tenants,
    platform_users,
    question_folders,
    question_visibility,
    questions,
    queue,
    roster_import,
    school_audit,
    school_bank,
    school_members,
    school_people,
    school_reports,
    school_tag_catalog,
    student,
    student_learning,
    submissions,
    tags,
    tenant,
    usage,
    user_password,
    variations,
)

ALL_ROUTERS: tuple[APIRouter, ...] = (
    health.router,
    auth.router,
    platform.router,
    platform_audit.router,
    platform_users.router,
    platform_health.router,
    platform_models_extra.router,
    # 阶段 14 B4：配额总览与跨租户用量聚合（``/platform/quotas``、``/platform/usage``）。
    platform_billing.router,
    platform_tenants.router,
    # 14 阶段 C3：POST /questions/visibility 是字面量路径，必须先于 questions.router 的 /{question_id}。
    question_visibility.router,
    questions.router,
    # 10 阶段 Task 14B：题目标签的两个端点——``GET /tags``（租户词表）与
    # ``PUT /questions/{id}/tags``（按名 get-or-create 后整集替换）。``/tags`` 不是
    # ``/questions`` 前缀下的资源，且 questions.py 已 1900+ 行，因此独立成模块（先例：
    # answer_imports 之于 documents）。路径与 questions.router 无冲突。
    tags.router,
    documents.router,
    # 10 阶段 Task 5B：答案卷补充导入的三个端点（挂在 /documents/{id}/answer-imports/* 下，
    # 与 documents.router 共用 prefix，段数不同、无路径冲突）。documents 之后注册即可。
    answer_imports.router,
    bank.router,
    # 11 阶段 Task 6：题库文件夹的创建/改名移动/删除（``/question-folders``，独立前缀，
    # 与 bank.router 的 ``/bank`` 无冲突）。
    question_folders.router,
    # 11 阶段 Task 9：变式生成与运行读取（``/questions/{id}/variations``、``/variation-runs/*``，完整路径，
    # 与 questions.router 的 ``/questions/{id}`` 段数不同、无冲突）。
    variations.router,
    papers.router,
    # 12 阶段 Task 3：卷库文件夹的创建/改名移动/删除（``/paper-folders``，独立前缀，
    # 与 papers.router 的 ``/paper-library``、``/papers`` 无冲突）。
    paper_folders.router,
    # 12 阶段 Task 4：我的模板（``/paper-templates``，独立前缀，与 papers.router 的
    # ``/papers``/``/paper-library`` 无冲突）。
    paper_templates.router,
    tenant.router,
    files.router,
    models.router,
    usage.router,
    queue.router,
    # 13 阶段 Task 6c：批改队列总览与恢复（``/queue/grading``、``/queue/grading/resume``）。与 queue.router 的
    # ``/queue``/``/queue/pause``/``/queue/resume`` 等都是字面量路径、段数或末段不同，互不冲突。
    grading_queue.router,
    # 13 阶段 Task 3：教师班级管理（``/classes``，独立前缀，与其余 router 无冲突）。
    classes.router,
    # 13 阶段 Task 4：布置作业（``/assignments``，独立前缀；模块内 ``/assignments/preview``
    # 字面量路径声明在 ``/assignments/{id}`` 之前）。
    assignments.router,
    # 13 阶段 Task 5：学生作答与交卷（``/student``，独立前缀；``/student/assignments`` 字面量路径在前）。
    student.router,
    # 13 阶段 Task 8：学生端错题本与自主练习（``/student/mistakes*``、``/student/practice*``）。
    # 与作答 / 结果的 ``routers/student.py``（Task 5/7）同一个 ``/student`` 前缀、路径互不重叠；
    # 模块内字面量路径 ``/student/practice/options`` 声明在 ``/student/practice/{session_id}`` 之前。
    student_learning.router,
    # 13 阶段 Task 7：教师批改台·按学生（``/submissions``，独立前缀；按题目视图、发布与报表
    # 在 ``assignments.py``）。
    submissions.router,
    # 13 追加需求：评语模板（``/comment-templates``，独立前缀，与其余 router 无冲突）。
    comment_templates.router,
    # 14 阶段 Task B6：学校审计日志（``/school/audit-logs``，学校管理员专用）。
    school_audit.router,
    # 14 阶段 Task C1：学校成员、邀请与班级任教（``/school/members|invitations|classes/{id}/teachers``）。
    school_members.router,
    # 14 阶段 Task C2：名册 CSV 导入（``POST /classes/{id}/roster/import``，租户域端点）。
    roster_import.router,
    # 14 阶段 C3：校管的校本库管理（/school/questions*、/school/contributions）。
    school_bank.router,
    # 14 阶段 Task C4：学校报表（``/school/assignments``、``/school/reports/*``，学校管理员专用）。
    school_reports.router,
    # 14 阶段 D2：标签目录（运营 /platform/tag-catalog、校管 /school/tag-catalog）。
    platform_tag_catalog.router,
    school_tag_catalog.router,
    # 14 阶段 D1：运营端平台公共题库（/platform/school-questions、/platform/public-questions*）。
    platform_public_bank.router,
    # 14 阶段 D3：组卷预设版本化。/platform/paper-presets* 为运营端；GET /paper-presets 租户可读。
    platform_paper_presets.router,
    paper_presets.router,
    # 14 阶段 R2：人员与班级关系图（运营 /platform/tenants/{id}/people、校管 /school/people）。
    platform_tenant_people.router,
    school_people.router,
    # 14 阶段 R1：重置密码（运营 / 校管教师 / 学生三个端点，见 user_password.py）。
    account_profile.platform_router,
    account_profile.school_router,
    user_password.platform_router,
    user_password.school_router,
    user_password.account_router,
)

__all__ = [
    "ALL_ROUTERS",
    "account_profile",
    "answer_imports",
    "assignments",
    "auth",
    "bank",
    "classes",
    "comment_templates",
    "documents",
    "files",
    "grading_queue",
    "health",
    "models",
    "paper_folders",
    "paper_presets",
    "paper_templates",
    "papers",
    "platform",
    "platform_audit",
    "platform_billing",
    "platform_health",
    "platform_models_extra",
    "platform_paper_presets",
    "platform_public_bank",
    "platform_tag_catalog",
    "platform_tenant_people",
    "platform_tenants",
    "question_folders",
    "question_visibility",
    "questions",
    "queue",
    "roster_import",
    "school_audit",
    "school_bank",
    "school_members",
    "school_people",
    "school_reports",
    "school_tag_catalog",
    "student",
    "student_learning",
    "submissions",
    "tags",
    "tenant",
    "usage",
    "user_password",
    "variations",
]
