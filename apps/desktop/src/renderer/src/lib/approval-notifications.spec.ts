import { describe, expect, it } from "vitest";
import {
  createApprovalNotifier,
  type NotificationHandle,
} from "../hooks/use-approval-notifications.js";

interface Created {
  title: string;
  body: string;
  tag: string;
  handle: NotificationHandle & { click: () => void };
}

/**
 * 判定时刻固定到中午。
 *
 * 通知策略默认"22:00–08:00 免打扰"，不钉时钟的话这份单测**白天全绿、夜里全红**——
 * 而失败信息看起来像"通知根本没创建"，与真实原因（现在是免打扰窗口）毫无关系。
 * E2E 那边上一轮已经钉过同一个坑，这里补上。
 */
const NOON = (): number => {
  const at = new Date();
  at.setHours(12, 0, 0, 0);
  return at.getTime();
};

function makeDeps(background: () => boolean, now: () => number = NOON) {
  const created: Created[] = [];
  const activated: string[] = [];
  return {
    created,
    activated,
    deps: {
      isBackground: background,
      now,
      create: (title: string, options: { body: string; tag: string }): NotificationHandle => {
        const handle = {
          click: () => {},
          setOnClick(handler: () => void) {
            handle.click = handler;
          },
          close: () => {},
        };
        created.push({ title, body: options.body, tag: options.tag, handle });
        return handle;
      },
      onActivate: (id: string) => activated.push(id),
    },
  };
}

const approval = (id: string) => ({ id, description: `想运行命令 ${id}` });

describe("审批系统通知", () => {
  it("窗口在前台时不弹", () => {
    const { created, deps } = makeDeps(() => false);
    createApprovalNotifier(deps).consider([approval("a1")]);
    expect(created).toHaveLength(0);
  });

  it("免打扰窗口内不弹（22:00 之后）", () => {
    // 把时刻造到 23:00：策略默认开免打扰，这时一条都不该弹
    const late = (): number => {
      const at = new Date();
      at.setHours(23, 0, 0, 0);
      return at.getTime();
    };
    const { created, deps } = makeDeps(() => true, late);
    createApprovalNotifier(deps).consider([approval("a1")]);
    expect(created).toHaveLength(0);
  });

  it("窗口在后台时弹一次，标题、正文、tag 都对", () => {
    const { created, deps } = makeDeps(() => true);
    createApprovalNotifier(deps).consider([approval("a1")]);
    expect(created).toHaveLength(1);
    expect(created[0]?.title).toBe("HiBot 需要你");
    expect(created[0]?.body).toBe("想运行命令 a1");
    expect(created[0]?.tag).toBe("a1");
  });

  it("同一个审批 id 重复到达不再弹（重连重放是常态）", () => {
    const { created, deps } = makeDeps(() => true);
    const notifier = createApprovalNotifier(deps);
    notifier.consider([approval("a1")]);
    notifier.consider([approval("a1")]);
    expect(created).toHaveLength(1);
    // 另一个审批仍然要弹
    notifier.consider([approval("a2")]);
    expect(created).toHaveLength(2);
  });

  it("点击通知回调带上审批 id", () => {
    const { created, activated, deps } = makeDeps(() => true);
    createApprovalNotifier(deps).consider([approval("a9")]);
    created[0]?.handle.click();
    expect(activated).toEqual(["a9"]);
  });

  it("通知服务不可用（抛错/返回 null）时降级，不挡住后续审批", () => {
    const activated: string[] = [];
    let thrown = false;
    const notifier = createApprovalNotifier({
      isBackground: () => true,
      create: () => {
        if (!thrown) {
          thrown = true;
          throw new Error("Notification is not available");
        }
        return {
          setOnClick: () => {},
          close: () => {},
        };
      },
      onActivate: (id) => activated.push(id),
    });
    expect(() => notifier.consider([approval("bad"), approval("good")])).not.toThrow();
    expect(activated).toEqual([]);
  });
});
