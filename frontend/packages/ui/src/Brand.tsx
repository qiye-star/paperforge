/**
 * 卷匠的标志与字标（docs/rebuild/09b §3，决策 44）。
 *
 * - 标志「圈题」：朱红手写圈（收尾越过起笔）圈住藏青横条。≥ 40px 三道（长 6u、6u、短 4u，笔画 / 行高 /
 *   行距同为 1u = 6.5/100），≤ 32px 简化成两道并加粗，缩小后不糊。以后换手绘描摹的路径只改这里。
 * - 字标「卷匠」：思源宋体 Bold（Noto Serif SC，SIL OFL 1.1）两字的轮廓，字距 0.12em。
 *   生成方式：从 Google Fonts 取只含这两个字的子集（css2?family=Noto+Serif+SC:wght@700&text=卷匠），
 *   用 fontTools 的 SVGPathPen 导出、翻转 y 轴、坐标取整。仓库不放字体文件，也不在运行时请求字体（决策 47）。
 */

const LOOP = "M74 20C56 10 24 14 15 38C8 60 26 86 52 86C78 86 93 66 88 44C85 30 76 20 60 17";

const WORDMARK_VIEWBOX = "0 0 2064 943";
const WORDMARK_PATH =
  "M571 524 623 475 718 551Q708 563 682 567Q680 643 670 685Q661 727 634 745Q617 756 592 762Q566 769 528 769Q529 749 526 732Q522 714 510 703Q498 693 474 684Q450 676 423 671V657Q442 658 466 660Q490 661 512 662Q533 664 541 664Q560 664 566 658Q574 651 577 617Q580 583 581 524ZM241 475V474L373 524H359V795Q359 808 368 813Q377 818 412 818H564Q603 818 636 817Q669 816 685 815Q699 814 706 810Q714 807 720 800Q730 786 742 756Q755 725 771 679H782L785 803Q814 813 824 824Q834 834 834 851Q834 871 822 885Q810 899 780 907Q749 915 694 920Q638 924 552 924H400Q339 924 304 916Q269 908 255 886Q241 863 241 820V524ZM635 524V552H301V524ZM781 109Q777 116 766 120Q756 125 740 122Q707 152 664 188Q622 224 578 251L565 242Q579 215 595 180Q611 144 626 106Q641 69 652 37ZM158 54Q225 63 263 83Q301 103 316 127Q330 151 327 174Q324 196 308 210Q291 224 268 225Q244 226 218 208Q215 181 204 154Q194 127 180 103Q165 79 150 60ZM643 391Q657 421 695 450Q733 480 798 504Q862 529 955 547L954 559Q916 568 896 588Q875 608 871 654Q794 625 744 580Q694 535 667 486Q640 436 628 396ZM564 38Q562 47 554 53Q545 59 525 60Q502 152 465 243Q428 334 368 415Q309 496 221 562Q133 627 8 669L0 659Q100 603 170 530Q241 456 288 370Q335 283 362 189Q389 95 401 0ZM835 303Q835 303 846 312Q857 322 874 337Q891 352 910 369Q928 386 943 401Q939 417 916 417H34L26 389H774ZM780 153Q780 153 790 162Q801 171 817 186Q833 200 850 216Q867 232 881 246Q878 262 854 262H88L80 234H724ZM1187 47 1316 96H1303V155Q1303 155 1275 155Q1247 155 1187 155V96ZM1275 125 1303 142V885H1311L1275 943L1157 874Q1166 863 1181 850Q1196 838 1208 833L1187 869V125ZM1943 765Q1943 765 1956 775Q1968 785 1987 801Q2006 817 2026 835Q2047 853 2064 869Q2060 885 2036 885H1258V856H1876ZM1916 16Q1916 16 1927 24Q1938 33 1954 47Q1971 61 1990 78Q2008 94 2023 108Q2019 124 1995 124H1261V96H1857ZM1945 255Q1927 271 1881 254Q1831 261 1763 265Q1695 269 1622 270Q1550 270 1483 266L1481 252Q1542 240 1608 222Q1675 205 1734 184Q1794 164 1834 145ZM1557 251Q1553 261 1531 264V414Q1531 460 1526 514Q1520 567 1502 622Q1483 677 1445 727Q1407 777 1342 818L1333 807Q1374 747 1392 680Q1411 613 1416 544Q1420 476 1420 412V207ZM1785 783Q1785 788 1760 800Q1736 812 1693 812H1673V407H1785ZM1897 331Q1897 331 1908 340Q1919 348 1937 362Q1955 375 1974 390Q1994 405 2010 419Q2006 435 1982 435H1463V407H1836Z";

const WORDMARK_RATIO = 2064 / 943;

const TONES = {
  light: { loop: "#B03A24", bar: "#1E4F91" },
  dark: { loop: "#E8735B", bar: "#FFFFFF" },
} as const;

export type BrandTone = keyof typeof TONES;

export interface BrandMarkProps {
  /** 边长（px）。≤ 32 用两道横条的简化版。 */
  size?: number;
  tone?: BrandTone;
  /** 需要单独朗读时传；不传则整个 SVG `aria-hidden`（旁边有字标或文字时）。 */
  title?: string;
  className?: string;
}

export function BrandMark({ size = 28, tone = "light", title, className }: BrandMarkProps) {
  const color = TONES[tone];
  const compact = size < 40;
  return (
    <svg
      className={["brand-mark", className].filter(Boolean).join(" ")}
      width={size}
      height={size}
      viewBox="0 0 100 100"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
    >
      <path d={LOOP} fill="none" stroke={color.loop} strokeWidth={compact ? 9 : 6.5} strokeLinecap="round" strokeLinejoin="round" />
      {compact ? (
        <>
          <rect x="30" y="36" width="42" height="10" rx="5" fill={color.bar} />
          <rect x="30" y="54" width="28" height="10" rx="5" fill={color.bar} />
        </>
      ) : (
        <>
          <rect x="32" y="35" width="39" height="6.5" rx="3.25" fill={color.bar} />
          <rect x="32" y="48" width="39" height="6.5" rx="3.25" fill={color.bar} />
          <rect x="32" y="61" width="26" height="6.5" rx="3.25" fill={color.bar} />
        </>
      )}
    </svg>
  );
}

export interface BrandLockupProps {
  /** 标志边长（px）；字标高度约为它的 0.64。 */
  markSize?: number;
  tone?: BrandTone;
  className?: string;
}

/** 标志 + 字标。字标颜色跟随 `currentColor`；整体朗读为「卷匠」。 */
export function BrandLockup({ markSize = 28, tone = "light", className }: BrandLockupProps) {
  const wordHeight = Math.round(markSize * 0.64);
  return (
    <span className={["brand-lockup", className].filter(Boolean).join(" ")} role="img" aria-label="卷匠">
      <BrandMark size={markSize} tone={tone} />
      <svg
        className="brand-wordmark"
        width={Math.round(wordHeight * WORDMARK_RATIO)}
        height={wordHeight}
        viewBox={WORDMARK_VIEWBOX}
        aria-hidden="true"
        focusable="false"
      >
        <path d={WORDMARK_PATH} fill="currentColor" />
      </svg>
    </span>
  );
}
