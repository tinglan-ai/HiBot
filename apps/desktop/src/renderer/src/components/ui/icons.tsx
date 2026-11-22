/** 归档按钮的图标。左栏 220px 放不下「归档」两个字，所以图标 + aria-label 承担语义。 */
export function ArchiveIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M2.5 4.5h11M4 4.5v7.5h8V4.5M6.5 7.5h3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 会话行的三个行内操作图标。
 *
 * 一行里还要放标题和时间，480px 的面板塞不下"重命名/导出/删除"六个字；
 * 图标保留 24px 的可点区，语义交给 aria-label 和 title——和左栏归档按钮同一套做法。
 */
export function RenameIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M3 13h2.2l7-7-2.2-2.2-7 7V13zM11.4 3.4l1.2 1.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ExportIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M8 2.5v7M5 6.8 8 9.8l3-3M3 13h10"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function TrashIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5 5 13h6l.5-8.5M6.8 7v3.6M9.2 7v3.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 工具卡的类别图标（5 个）。
 *
 * 按"它要对我的电脑做什么"分族，而不是一个工具一个图标：工具会一直加，
 * 族只有五种——新工具落进现有族就能上卡，不用每次补一张 SVG。
 * 16px 线稿、currentColor：颜色交给容器的语义 token，深浅主题都跟着走。
 */
export function ToolReadIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M4 2.5h4.4L12 6v7.5H4zM8.4 2.5V6H12M6 8.5h4M6 10.8h4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 写：铅笔压在纸上（delete_path 也归这一族，它同样在改磁盘） */
export function ToolWriteIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M2.5 13.5h3L13 6 10 3l-7.5 7.5zM7.6 5.4 10.6 8.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 命令：终端窗口里的提示符 */
export function ToolCommandIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M2.5 3.5h11v9h-11zM5 6.6l1.9 1.6L5 9.8M8.6 9.8h2.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 搜索：按内容/文件名找 */
export function ToolSearchIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M10.6 3.6a4 4 0 1 0 0 5.6 4 4 0 0 0 0-5.6zM9.8 9.8l3 3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 申请工具：圈里加一个，表示"要更多能力" */
export function ToolRequestIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M8 2.6a5.4 5.4 0 1 0 0 10.8A5.4 5.4 0 0 0 8 2.6zM8 5.6v4.8M5.6 8h4.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 搜索：左栏过滤同事 / 面板搜索共用 */
export function SearchIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="7" cy="7" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="m10.2 10.2 3.2 3.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
