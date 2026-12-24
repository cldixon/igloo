/** The bucket of an instance in a container: any S3-compatible one, from its IGLOO_S3_* variables. */
import { SINGLE_CONNECTION_ID, type ConnectionOpener } from "@igloo/storage";
import { defaultCredentials, fromEnv, s3Opener } from "@igloo/storage/s3";
import type { BucketReader, Env } from "./settings.ts";

/** Any valid DID: fromEnv wants one, but the real owner isn't known until the claim. */
const NOBODY = `did:plc:${"a".repeat(24)}`;

/** @igloo/storage reads and checks its own variables. */
export const s3Bucket: BucketReader = async (env) => {
  const connection = await fromEnv(env, NOBODY).connections.get(SINGLE_CONNECTION_ID);
  const { id: _id, owner: _owner, ...bucket } = connection!;
  return bucket;
};

/** Without a key, the AWS default credential chain. Call s3Bucket first: it checks the variables. */
export function s3FromEnv(env: Env): ConnectionOpener {
  const accessKeyId = env.IGLOO_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.IGLOO_S3_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) return s3Opener(defaultCredentials());
  return s3Opener({ forConnection: async () => async () => ({ accessKeyId, secretAccessKey }) });
}
