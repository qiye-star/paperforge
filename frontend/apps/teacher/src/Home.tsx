/**
 * 工作台首页（"卷匠"改版落地）——原先是 `App.tsx` 里内联的 `Home`，T13 把上传工作台挂到
 * `/` 之后整体搬到这里，注册在 `/dashboard`（**不进侧栏导航**）。
 *
 * 为什么不是删掉：示例数字是占位数据，真实的待批改/题库统计由 10~12 阶段接入端点后替换，
 * 见下方 `.workbench-note`。它的去留由 11/12 阶段决定——那两阶段会拿到真实的统计端点，
 * 届时要么把这里接到真数据上重新出现在导航里，要么确认它被 `/bank` 的概览取代后删除。
 * 在那之前保留它，避免"上传工作台占了首页"顺手把一块已有页面弄丢。
 */
import { BentoCard, ClickSpark, GlareHover } from "@jianti/ui";
import { Link } from "react-router";

export function Home() {
  return (
    <div className="page-shell">
      <div className="workbench-head">
        <h1 className="workbench-headline">把每一道题，磨成手艺</h1>
        <p className="workbench-sub">汇总待批改、题库动态与最近试卷，一眼看清今天要做的事。</p>
      </div>

      <GlareHover>
        <ClickSpark sparkColor="#ffffff">
          {/* T13 修正：原先误链到 `/bank`。上传工作台就是首页 `/`（docs/plan/10 §2.2、裁定 #10）。 */}
          <Link to="/" className="hero-cta">
            <span className="hero-cta-text">
              <strong>从一份 PDF 开始</strong>
              <span>上传试卷，卷匠帮你识别题目、划好边界，审核通过即入库</span>
            </span>
            <span className="hero-cta-action">上传试卷</span>
          </Link>
        </ClickSpark>
      </GlareHover>

      <div className="bento-row">
        <BentoCard category="待批改" value="12" unit="份" description="九年级(2)班周测 3 份" />
        <BentoCard category="题库总量" value="486" unit="道题" description="本周新增 63 题" />
        <BentoCard category="本周制卷" value="3" unit="份" description="1 份进入打印前校对" />
      </div>
      <p className="workbench-note">示例数据 · 10~12 阶段接入真实统计后自动更新</p>

      <ul className="workspace-ledger">
        <li>
          <span className="ledger-mark">✓</span>
          <div className="ledger-body">
            <strong>已通过审核：函数与导数</strong>
            <span>12 道题，2 处坐标校正</span>
          </div>
        </li>
        <li>
          <span className="ledger-mark">2</span>
          <div className="ledger-body">
            <strong>生成变式：三角函数应用</strong>
            <span>4 道候选，等待采用</span>
          </div>
          <span className="ledger-count">4</span>
        </li>
        <li>
          <span className="ledger-mark">3</span>
          <div className="ledger-body">
            <strong>新增题库来源：2024 届期末真题</strong>
            <span>已入库 63 题</span>
          </div>
        </li>
      </ul>
    </div>
  );
}
