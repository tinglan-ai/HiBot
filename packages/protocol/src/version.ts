/** 协议版本。不兼容变更时升主版本，并保留旧版一个周期。 */
export const PROTOCOL_VERSION = 1 as const;

/** 运行期常量：所有路径都以 /v1 前缀。 */
export const API_PREFIX = "/v1" as const;
