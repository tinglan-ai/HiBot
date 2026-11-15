/**
 * 12 个内置头像。
 *
 * 全部用 currentColor：同一个 SVG 放到不同主题 / 不同角色色下自动换色，
 * 不需要为 8 个角色色各存一份文件。48×48 viewBox 配合圆底，
 * 在 18px 的左栏和 64px 的表单预览里都保持同一个轮廓。
 */
export type AvatarPresetCategory = "几何" | "动物" | "物件";

export interface AvatarPreset {
  /** 存进 agents.avatar 的就是 preset:<id>，只允许小写字母、数字与连字符 */
  id: string;
  label: string;
  category: AvatarPresetCategory;
  Svg: () => React.JSX.Element;
}

/** 统一圆底：所有预设都坐在一块淡色圆上，列表里才有一致的"头像"感 */
function Frame({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" width="100%" height="100%" focusable="false">
      <circle cx="24" cy="24" r="24" fill="currentColor" opacity="0.16" />
      {children}
    </svg>
  );
}

function GeomCircle(): React.JSX.Element {
  return (
    <Frame>
      <circle cx="24" cy="24" r="11" fill="none" stroke="currentColor" strokeWidth="3" />
      <circle cx="24" cy="24" r="3.5" fill="currentColor" />
    </Frame>
  );
}

function GeomSquare(): React.JSX.Element {
  return (
    <Frame>
      <rect
        x="14"
        y="14"
        width="20"
        height="20"
        rx="4"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
      />
      <rect x="21" y="21" width="6" height="6" rx="1.5" fill="currentColor" />
    </Frame>
  );
}

function GeomTriangle(): React.JSX.Element {
  return (
    <Frame>
      <path
        d="M24 12 37 34H11Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <circle cx="24" cy="28" r="3.5" fill="currentColor" />
    </Frame>
  );
}

function GeomWave(): React.JSX.Element {
  return (
    <Frame>
      <g fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
        <path d="M12 20c4-5 8-5 12 0s8 5 12 0" />
        <path d="M12 28c4-5 8-5 12 0s8 5 12 0" opacity="0.7" />
      </g>
    </Frame>
  );
}

function AnimalCat(): React.JSX.Element {
  return (
    <Frame>
      <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinejoin="round" strokeLinecap="round">
        <path d="M15 20l1-8 7 4h2l7-4 1 8v9c0 6-4 9-9 9s-9-3-9-9z" />
        <path d="M11 25h4M33 25h4M11 30h4M33 30h4" opacity="0.7" />
      </g>
      <circle cx="20" cy="25" r="1.8" fill="currentColor" />
      <circle cx="28" cy="25" r="1.8" fill="currentColor" />
    </Frame>
  );
}

function AnimalFox(): React.JSX.Element {
  return (
    <Frame>
      <path
        d="M10 14l10-2 4 5 4-5 10 2-6 22-8-5-8 5z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinejoin="round"
      />
      <circle cx="20" cy="24" r="1.8" fill="currentColor" />
      <circle cx="28" cy="24" r="1.8" fill="currentColor" />
      <path d="M21 31h6l-3 4z" fill="currentColor" />
    </Frame>
  );
}

function AnimalOwl(): React.JSX.Element {
  return (
    <Frame>
      <ellipse cx="24" cy="27" rx="13" ry="14" fill="none" stroke="currentColor" strokeWidth="2.6" />
      <circle cx="19" cy="23" r="5" fill="none" stroke="currentColor" strokeWidth="2.4" />
      <circle cx="29" cy="23" r="5" fill="none" stroke="currentColor" strokeWidth="2.4" />
      <circle cx="19" cy="23" r="2" fill="currentColor" />
      <circle cx="29" cy="23" r="2" fill="currentColor" />
      <path d="M21 31h6l-3 4z" fill="currentColor" />
    </Frame>
  );
}

function AnimalWhale(): React.JSX.Element {
  return (
    <Frame>
      <path
        d="M11 28c0-7 6-12 15-12 7 0 11 4 11 10 0 7-6 10-13 10-8 0-13-2-13-8z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinejoin="round"
      />
      <path d="M36 24l6-4v9z" fill="currentColor" />
      <circle cx="31" cy="26" r="1.6" fill="currentColor" />
      <path d="M22 15c0-3 2-5 5-5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </Frame>
  );
}

function ObjectPen(): React.JSX.Element {
  return (
    <Frame>
      <path
        d="M15 34l3-9 14-14 6 6-14 14-9 3z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.8"
        strokeLinejoin="round"
      />
      <path d="M30 13l5 5" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
    </Frame>
  );
}

function ObjectSearch(): React.JSX.Element {
  return (
    <Frame>
      <circle cx="22" cy="22" r="9" fill="none" stroke="currentColor" strokeWidth="3" />
      <path d="M28.5 28.5 37 37" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </Frame>
  );
}

function ObjectChart(): React.JSX.Element {
  return (
    <Frame>
      <path d="M13 12v23h23" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
      <rect x="17" y="24" width="4" height="7" rx="1" fill="currentColor" opacity="0.75" />
      <rect x="24" y="20" width="4" height="11" rx="1" fill="currentColor" opacity="0.75" />
      <rect x="31" y="16" width="4" height="15" rx="1" fill="currentColor" opacity="0.75" />
    </Frame>
  );
}

function ObjectGear(): React.JSX.Element {
  return (
    <Frame>
      <g stroke="currentColor" strokeWidth="3" strokeLinecap="round">
        <path d="M24 7v4M24 37v4M7 24h4M37 24h4M12 12l3 3M36 12l-3 3M12 36l3-3M36 36l-3-3" />
      </g>
      <circle cx="24" cy="24" r="11" fill="none" stroke="currentColor" strokeWidth="3" />
      <circle cx="24" cy="24" r="4" fill="currentColor" />
    </Frame>
  );
}

export const AVATAR_PRESETS: readonly AvatarPreset[] = [
  { id: "geom-circle", label: "圆形", category: "几何", Svg: GeomCircle },
  { id: "geom-square", label: "方形", category: "几何", Svg: GeomSquare },
  { id: "geom-triangle", label: "三角", category: "几何", Svg: GeomTriangle },
  { id: "geom-wave", label: "波纹", category: "几何", Svg: GeomWave },
  { id: "animal-cat", label: "猫", category: "动物", Svg: AnimalCat },
  { id: "animal-fox", label: "狐狸", category: "动物", Svg: AnimalFox },
  { id: "animal-owl", label: "猫头鹰", category: "动物", Svg: AnimalOwl },
  { id: "animal-whale", label: "鲸鱼", category: "动物", Svg: AnimalWhale },
  { id: "object-pen", label: "笔", category: "物件", Svg: ObjectPen },
  { id: "object-search", label: "放大镜", category: "物件", Svg: ObjectSearch },
  { id: "object-chart", label: "图表", category: "物件", Svg: ObjectChart },
  { id: "object-gear", label: "齿轮", category: "物件", Svg: ObjectGear },
];

export function avatarPresetById(id: string): AvatarPreset | undefined {
  return AVATAR_PRESETS.find((preset) => preset.id === id);
}
