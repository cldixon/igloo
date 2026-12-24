/** One bucket, or one folder in it, and the key that opens it. */
export interface Connection {
  /** The provider's S3 address; absent for AWS. */
  endpoint?: string;
  region: string;
  bucket: string;
  /** Igloo sees nothing outside this folder. "" or ends in "/". */
  prefix: string;
  /** Put the bucket in the path instead of the host name, for providers that need it. */
  pathStyle: boolean;
  /** With `read`, the store refuses every write itself. */
  access: "read" | "write";
  accessKeyId: string;
  secretAccessKey: string;
}
