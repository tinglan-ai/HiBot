export {};

declare global {
  interface Window {
    readonly hibot: {
      readonly origin: string;
      readonly token: string;
      readonly platform: string;
    };
  }
}
