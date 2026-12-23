/**
 * Every call Igloo makes to AT Protocol Spaces from TypeScript. Spaces are in
 * beta, so nothing outside this package may name a `com.atproto.space.*` or
 * `com.atproto.memberspace.*` method.
 */
export * from "./gate.ts";
export * from "./nsid.ts";
export * from "./owner.ts";
export * from "./reader.ts";
export * from "./scopes.ts";
export * from "./support.ts";
export * from "./uri.ts";
export {
  errorName,
  type FetchLike,
  passwordFetch,
  pdsCall,
  type PdsCall,
  type RequestOptions,
  SpacesError,
  type XrpcParams,
} from "./xrpc.ts";
