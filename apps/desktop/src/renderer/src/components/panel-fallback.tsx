import { Suspense } from "react";

/**
 * 懒加载面板的占位。
 *
 * 为什么要"看起来像一个面板"而不是一句白字：弹层是固定定位的遮罩，
 * 底下的主界面不会因为这里换内容而移动——但用户点完按钮到面板真的挂上来之间，
 * 如果屏幕上什么都没有，他得到的信息是"点了没反应"，于是再点一次。
 * 所以这里立刻给出遮罩 + 一块同样大小的面板，文案写清在打开中。
 *
 * 不播 settings 的淡入/升起动画：真正的面板挂上来时还会再播一次，
 * 连着播两遍看起来像闪了一下。这里只负责"我已经收到你的点击了"。
 */
export function PanelFallback(): React.JSX.Element {
  return (
    <div className="settings settings--loading" data-testid="panel-loading">
      <div className="settings__panel settings__panel--loading">
        {/* role=status：读屏用户同样需要知道"打开了，在加载"，而不是一片静默 */}
        <p className="settings__hint" role="status">
          打开中…
        </p>
      </div>
    </div>
  );
}

/**
 * 一个面板的懒加载边界。
 *
 * 每个面板各自一个 Suspense，而不是所有弹层共用一个：共用的话，
 * 打开 A 时正在加载的 B 也会一起把 fallback 顶出来（React 会取最近的边界）。
 */
export function PanelBoundary({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <Suspense fallback={<PanelFallback />}>{children}</Suspense>;
}
