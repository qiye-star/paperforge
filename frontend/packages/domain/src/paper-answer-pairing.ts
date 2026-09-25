/**
 * 试卷 / 答案卷 配对检测（纯逻辑，零 IO、零框架依赖）。
 *
 * docs/plan/10 §2.2/§2.4：批量拖入文件后、开始任何上传之前先跑一次这个函数，只要发现配对组
 * 就弹 `PairDetectionPrompt`（文案见 docs/rebuild/10 §1.3b），默认动作是「只导入答案卷」
 * ——实测真实题库里答案卷是试卷卷的超集（含题干+选项+分值+解析），两份都入库每道题会重复两次。
 * 所以本函数的输出必须让 UI 能把「哪份是试卷、哪份是答案」分得清清楚楚。
 *
 * ## 标记的检查顺序（这是本模块最容易写错的一处）
 *
 * **答案标记必须整组先于试卷标记检查**，因为「答案卷」这个标记里含一个「卷」字——它是试卷
 * 标记。若按「先试卷后答案」或在同一个循环里顺序试探，`2020答案卷.pdf` 会先撞上 `卷` 被判成
 * 试卷，于是同一份文件既是试卷又是答案，一组都配不出来。答案是**按角色分组、组内长标记优先**：
 *
 *   1. 先在整串里找答案标记：`参考答案` → `答案卷` → `答案`（长的在前）
 *   2. 找不到才找试卷标记：`试卷` → `试题` → `卷`（长的在前）
 *
 * 角色内部「长的在前」同样必要：`2020试卷.pdf` 必须先剥 `试卷`（否则先剥 `卷` 会留下 `2020试`）；
 * `2020参考答案.pdf` 必须先剥 `参考答案`；`2020答案卷.pdf` 必须先剥 `答案卷`（否则剥 `答案`
 * 会留下一个 `2020卷`，与 `2020答案.pdf` 的词干对不上）。剥掉的是**第一个命中的标记**。
 *
 * 一个文件名同时含两类标记时（如 `2020试卷答案.pdf`），按上面的顺序判成**答案**——这与默认
 * 动作一致（只导入答案卷），且答案卷本就是超集，保守方向不会丢题。
 *
 * ## 词干归一化与分组
 *
 * 归一化链：`去首尾空白 → 去掉最后一个扩展名 → casefold`；再剥掉角色标记、去首尾空白得到
 * `stem`。CJK 大小写无意义，casefold 只影响拉丁字母的词干（`MockA试卷` 与 `mocka答案` 同组）。
 *
 * **刻意不做的事**：不折叠连字符/下划线等分隔符，也不做编辑距离之类的模糊匹配。`2020-试卷.pdf`
 * 与 `2020答案.pdf` 因此不会配成一组——宁可留在 `unpaired` 让教师手工处理，也不冒「把两份无关
 * 文件配成一对、于是默认只导答案卷时静默丢掉一份试卷」的风险。
 *
 * `groups` 只收**两侧都齐**的词干（既有试卷又有答案）；某个词干只出现单侧时，它名下的文件
 * 全部落进 `unpaired`（与「单独一份试卷 → unpaired」一致）。同一词干、同一角色出现多份时
 * **先到先得**：第一份占住该角色，多出来的进 `unpaired`——形如 `{paper, answer}` 的组只能表达
 * 一对一，多出来的不猜、也不丢。
 *
 * 输出顺序稳定：`groups` 按词干首次出现的顺序，`unpaired` 按输入顺序。`paper`/`answer` 存的是
 * **原始文件名**（UI 要拿它去上传），`stem` 存归一化后的词干（小写）。
 */

/** 答案侧标记，长的在前——先命中先剥，见模块头。 */
const ANSWER_MARKERS = ["参考答案", "答案卷", "答案"] as const;
/** 试卷侧标记，长的在前——`试卷` 含 `卷`，必须先剥 `试卷`。 */
const PAPER_MARKERS = ["试卷", "试题", "卷"] as const;

type Role = "paper" | "answer";

/** 一组配对：词干 + 两侧的原始文件名。两侧都非空才构成组（见模块头）。 */
export type PaperAnswerGroup = {
  /** 剥掉角色标记后的归一化词干（已 casefold）。 */
  stem: string;
  /** 试卷侧原始文件名。 */
  paper: string;
  /** 答案卷侧原始文件名。 */
  answer: string;
};

export type PaperAnswerPairing = {
  /** 两侧都齐的配对组，按词干首次出现顺序。 */
  groups: PaperAnswerGroup[];
  /** 没配上对的原始文件名（无标记 / 只有单侧 / 同角色多份的落选者），按输入顺序。 */
  unpaired: string[];
};

/**
 * 去掉最后一个扩展名。开头的点（`.DS_Store`）不算扩展名分隔符，整名保留——
 * 否则这类文件会被剥成空串。
 */
function stripExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/** 归一化文件名：去首尾空白 → 去扩展名 → casefold（标记是 CJK，不受影响）。 */
function normalizeFileName(raw: string): string {
  return stripExtension(raw.trim()).toLowerCase();
}

/**
 * 判定角色并给出命中的标记。答案整组先查（见模块头），角色内长的标记先查。
 * 找不到任何标记返回 `null`（这份文件与配对无关）。
 */
function classify(name: string): { role: Role; marker: string } | null {
  for (const marker of ANSWER_MARKERS) {
    if (name.includes(marker)) return { role: "answer", marker };
  }
  for (const marker of PAPER_MARKERS) {
    if (name.includes(marker)) return { role: "paper", marker };
  }
  return null;
}

/**
 * 检测试卷 / 答案卷配对。
 *
 * @param fileNames 原始文件名（可含扩展名），顺序即输出顺序。
 */
export function detectPaperAnswerPairs(fileNames: readonly string[]): PaperAnswerPairing {
  // 第一遍：逐份分类，决定它的词干与角色；无标记的记为 null。
  const classified: ({ stem: string; role: Role } | null)[] = fileNames.map((original) => {
    const name = normalizeFileName(original);
    const found = classify(name);
    if (!found) return null;
    return { stem: name.replace(found.marker, "").trim(), role: found.role };
  });

  // 第二遍：按词干首次出现的顺序建桶；同一角色先到先得。
  const stemOrder: string[] = [];
  const buckets = new Map<string, { paper?: number; answer?: number }>();
  classified.forEach((entry, index) => {
    if (!entry) return;
    let bucket = buckets.get(entry.stem);
    if (!bucket) {
      bucket = {};
      buckets.set(entry.stem, bucket);
      stemOrder.push(entry.stem);
    }
    if (bucket[entry.role] === undefined) bucket[entry.role] = index;
  });

  // 第三遍：两侧都齐的词干成组；入选的索引标记为已配对。
  const groups: PaperAnswerGroup[] = [];
  const paired = new Set<number>();
  for (const stem of stemOrder) {
    const bucket = buckets.get(stem);
    if (!bucket || bucket.paper === undefined || bucket.answer === undefined) continue;
    groups.push({
      stem,
      paper: fileNames[bucket.paper]!,
      answer: fileNames[bucket.answer]!,
    });
    paired.add(bucket.paper);
    paired.add(bucket.answer);
  }

  // 其余按输入顺序落进 unpaired（无标记的、单侧的、同角色多出来的）。
  const unpaired = fileNames.filter((_, index) => !paired.has(index));

  return { groups, unpaired };
}
