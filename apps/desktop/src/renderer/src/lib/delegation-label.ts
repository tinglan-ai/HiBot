/**
 * 「由 X 委派」的文案。
 *
 * 单独抽出来是为了能测：组件测试要 jsdom，而这条规则只是字符串拼接——
 * 名字里可能有引号、全角括号，读屏文案还要分展开/收起两态，值得用纯函数盯住。
 */

export interface DelegationLabelInput {
  /** 发起委派的同事名字（宿主已按当前名字解析，不是历史里的旧名） */
  byName: string;
}

/** 视觉标签：↳ 由「小周」委派（箭头由组件补，函数只管文字） */
export function delegationLabel({ byName }: DelegationLabelInput): string {
  return `由「${byName}」委派`;
}

/**
 * 读屏文案。
 *
 * aria-expanded 只告诉辅助技术在"展开/收起"，按钮叫什么还得自己说全：
 * 名字必须念出来，否则一排消息里只听得到"委派"两个字，不知道是谁叫的。
 */
export function delegationAriaLabel(input: DelegationLabelInput & { expanded: boolean }): string {
  return `${delegationLabel(input)}，${input.expanded ? "收起" : "展开"}委派原因`;
}
