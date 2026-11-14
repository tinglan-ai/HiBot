export {};

declare global {
  interface Window {
    readonly hibot: {
      readonly origin: string;
      readonly token: string;
      readonly platform: string;
      /** 导出文本：由外壳弹保存框，路径由用户决定 */
      saveTextFile(input: { defaultName: string; content: string }): Promise<{ saved: boolean }>;
    };
  }
}
